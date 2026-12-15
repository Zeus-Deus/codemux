import { SidebarHeader as ShadcnSidebarHeader, useSidebar } from "@/components/ui/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Toggle } from "@/components/ui/toggle";
import { startNewHomeAgent } from "@/lib/agent-chat/new-home-agent";
import { useUIStore } from "@/stores/ui-store";
import { useFeatureFlags } from "@/stores/feature-flags";
import { Activity, Folder, Plus, Search as SearchIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTitlebarOverlay } from "@/hooks/use-gui-chrome";
import { cn } from "@/lib/utils";
import { useSidebarViewStore } from "./sidebar-view-store";
import { PluginSidebarLayoutMenu } from "@/components/plugins/PluginTreeSidebar";

export function useNewAgentAction() {
  const setShowNewWorkspaceDialog = useUIStore((s) => s.setShowNewWorkspaceDialog);
  const enableAgentChat = useFeatureFlags((s) => s.enableAgentChat);
  const enableLazyWorkspaceCreation = useFeatureFlags(
    (s) => s.enableLazyWorkspaceCreation,
  );

  const handleNewAgent = (e: React.MouseEvent) => {
    if (e.shiftKey || !enableAgentChat) {
      setShowNewWorkspaceDialog(true);
      return;
    }
    if (enableLazyWorkspaceCreation) {
      startNewHomeAgent();
      return;
    }
    setShowNewWorkspaceDialog(true);
  };
  return handleNewAgent;
}

export function SidebarActionRow() {
  const { state } = useSidebar();
  // Only the floating titlebar overlays this header. With legacy chrome the
  // in-flow `h-9` bar already sits above the sidebar, so the extra clearance
  // would just be dead padding above the header row.
  const titlebarOverlay = useTitlebarOverlay();
  const setShowCommandPalette = useUIStore((s) => s.setShowCommandPalette);
  const handleNewAgent = useNewAgentAction();

  if (state === "collapsed") {
    return (
      <ShadcnSidebarHeader className="gap-0 p-0">
        <div
          data-testid="sidebar-action-row-collapsed"
          className={cn(
            "flex flex-col items-center gap-1 px-1 pb-2",
            titlebarOverlay ? "pt-11" : "pt-2",
          )}
        >
          <Tooltip delayDuration={300}>
            <TooltipTrigger asChild>
              <Button
                variant="default"
                size="icon-sm"
                aria-label="New agent"
                onClick={handleNewAgent}
              >
                <Plus className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right" shortcut="newAgent" hint="Shift-click for a workspace">
              New agent
            </TooltipContent>
          </Tooltip>

          <Tooltip delayDuration={300}>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Search"
                onClick={() => setShowCommandPalette(true)}
                className="text-muted-foreground"
              >
                <SearchIcon className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right" shortcut="commandPalette">
              Search
            </TooltipContent>
          </Tooltip>

        </div>
      </ShadcnSidebarHeader>
    );
  }

  return (
    <ShadcnSidebarHeader className="gap-0 p-0">
      <div
        data-testid="sidebar-action-row-expanded"
        className={titlebarOverlay ? "pt-11" : "pt-3"}
      />
    </ShadcnSidebarHeader>
  );
}

export function SidebarViewSwitch() {
  const view = useSidebarViewStore((s) => s.view);
  const setView = useSidebarViewStore((s) => s.setView);

  return (
    <>
      <Tooltip>
        <Toggle
          asChild
          pressed={view !== "projects"}
          onPressedChange={() => setView("activity")}
          aria-label="Activity view"
          data-sidebar-view="activity"
          className="size-7 min-w-7 shrink-0 p-0 text-subtle-foreground"
        >
          <TooltipTrigger>
            <Activity className="size-3.5" />
          </TooltipTrigger>
        </Toggle>
        <TooltipContent side="bottom" shortcut="toggleSidebarView">
          Activity view
        </TooltipContent>
      </Tooltip>
      <Tooltip>
        <Toggle
          asChild
          pressed={view === "projects"}
          onPressedChange={(pressed) => setView(pressed ? "projects" : "activity")}
          aria-label="Projects view"
          data-sidebar-view-switch
          data-sidebar-view="projects"
          className="size-7 min-w-7 shrink-0 p-0 text-subtle-foreground"
        >
          <TooltipTrigger>
            <Folder className="size-3.5" />
          </TooltipTrigger>
        </Toggle>
        <TooltipContent side="bottom" shortcut="toggleSidebarView">
          Projects view
        </TooltipContent>
      </Tooltip>
    </>
  );
}

export function SidebarHeaderActions() {
  const setShowCommandPalette = useUIStore((s) => s.setShowCommandPalette);
  const handleNewAgent = useNewAgentAction();

  return (
    <>
      <SidebarViewSwitch />
      <PluginSidebarLayoutMenu />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Search"
            onClick={() => setShowCommandPalette(true)}
            className="text-muted-foreground"
          >
            <SearchIcon className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom" shortcut="commandPalette">
          Search
        </TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="default"
            size="icon-sm"
            aria-label="New agent"
            onClick={handleNewAgent}
            className="ml-0.5"
          >
            <Plus className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom" shortcut="newAgent" hint="Shift-click for a workspace">
          New chat in home directory
        </TooltipContent>
      </Tooltip>
    </>
  );
}
