import { TitlebarActions, useTitlebarActionsWidth } from "@/contrib/react/titlebar-actions";
import {
  PanelLeft,
  PanelRight,
  ChevronDown,
  ExternalLink,
  Maximize2,
  Minimize2,
} from "lucide-react";
import { WindowControls } from "./window-chrome";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { RemoteConnectionChip } from "@/components/remote/remote-connection-indicator";
import { ResourceMonitor } from "./resource-monitor";
import { TitleBarHeading, TitleBarTabs } from "./title-bar-tabs";
import { RunButton } from "./run-button";
import { AgentLauncher, DraftAgentLauncher } from "./agent-launcher";
import {
  WorkspaceDetailsHost,
  WorkspaceDetailsToggle,
} from "./workspace-details/workspace-details-panel";
import { EditorMenuItems } from "./editor-menu-items";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { resolveRightPanelWidth } from "@/lib/right-panel-width";
import {
  RIGHT_PANEL_RESIZER_REACH,
  panelClusterRight,
  topRightReserve,
} from "@/lib/titlebar-geometry";
import { PaneActionButton } from "./right-panel/pane-actions";
import {
  BAND_CONTROL_HOVER,
  BAND_CONTROL_RADIUS,
} from "./titlebar-control-style";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import {
  projectDisplayName,
  resolveProjectRoot,
  useActiveWorkspace,
  useActiveWorkspaceId,
  useAppStore,
  useHomeDir,
} from "@/stores/app-store";
import { useDraftGuiChrome, useGuiChrome } from "@/hooks/use-gui-chrome";
import {
  selectActiveDraft,
  useChatDraftStore,
  type ChatDraft,
} from "@/stores/chat-draft-store";
import { usePresetStore } from "@/hooks/use-preset-store";
import { useSidebarGapWidth } from "@/hooks/use-sidebar-gap-width";
import { useTitlebarPinsStore } from "@/stores/titlebar-pins-store";
import { RIGHT_PANEL_EMPTY, useUIStore } from "@/stores/ui-store";
import { selectUtilityPage } from "@/lib/utility-pages";
import { toast } from "@/lib/toast";
import { applyPreset } from "@/tauri/commands";
import { launchAgentChatPane } from "@/lib/agent-chat/launch-pane";
import { cn } from "@/lib/utils";
import { EditorIcon } from "@/components/icons/editor-icon";
import { PresetIcon } from "@/components/icons/preset-icon";
import type { TerminalPreset, WorkspaceSnapshot } from "@/tauri/types";
import { useEditorLauncher } from "@/hooks/use-editor-launcher";
import { useRootFontPx } from "@/hooks/use-root-font-px";
import {
  selectShowResourceMonitor,
  useSyncedSettingsStore,
} from "@/stores/synced-settings-store";
import { describeError } from "@/lib/describe-error";

function IdeLauncher() {
  const { editors, defaultEditor, defaultEditorId, isLoading, open, unavailable } =
    useEditorLauncher();

  if (unavailable) return null;

  return (
    <div className="flex items-center">
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={() => defaultEditor && open(defaultEditor.id)}
            disabled={isLoading || !defaultEditor}
            className={cn(
              "flex h-7 items-center gap-1.5 rounded-l-sm px-2 text-label font-medium text-muted-foreground",
              BAND_CONTROL_HOVER,
              isLoading && "pointer-events-none text-subtle-foreground",
            )}
          >
            {defaultEditor ? (
              <EditorIcon id={defaultEditor.id} className="size-3.5" />
            ) : (
              <ExternalLink className="size-3 shrink-0" />
            )}
            <span className="hidden sm:inline">
              {defaultEditor?.name ?? "Open"}
            </span>
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {defaultEditor ? `Open in ${defaultEditor.name}` : "Open in editor"}
        </TooltipContent>
      </Tooltip>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            disabled={isLoading}
            aria-label="Choose editor"
            className={cn(
              "flex h-7 w-5 items-center justify-center rounded-r-sm text-subtle-foreground",
              BAND_CONTROL_HOVER,
              isLoading && "pointer-events-none",
            )}
          >
            <ChevronDown className="size-3" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <EditorMenuItems
            editors={editors}
            defaultEditorId={defaultEditorId}
            onOpen={open}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function SidebarToggleButton({
  open,
  onToggle,
}: {
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Toggle sidebar"
          aria-pressed={open}
          onClick={onToggle}
          className="text-muted-foreground"
        >
          <PanelLeft className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom" shortcut="toggleSidebar">
        Toggle sidebar
      </TooltipContent>
    </Tooltip>
  );
}

function RightPanelChromeCluster({
  workspaceId,
  remPx,
  pluginWidth,
}: {
  workspaceId: string;
  remPx: number;
  pluginWidth: number;
}) {
  const setRightPanelTab = useUIStore((s) => s.setRightPanelTab);
  const collapseRightPanel = useUIStore((s) => s.collapseRightPanel);
  const toggleMaximized = useUIStore((s) => s.toggleRightPanelMaximized);
  const maximized = useUIStore((s) => s.rightPanelMaximized);
  const rightPanelTab = useUIStore(
    (s) => s.rightPanelTabs[workspaceId] ?? null,
  );
  const open = rightPanelTab !== null;

  const togglePanel = () => {
    if (open) collapseRightPanel(workspaceId);
    else setRightPanelTab(workspaceId, RIGHT_PANEL_EMPTY);
  };

  return (
    <div
      data-testid="titlebar-panel-cluster"
      className="pointer-events-auto absolute top-1 z-10 flex h-8 items-center gap-1"
      style={{ right: `${panelClusterRight(isRemoteClient(), remPx) + pluginWidth}px` }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <ResourceMonitor variant="ghost" />
      <WorkspaceDetailsToggle disabled={open && maximized} />
      {open && (
        <PaneActionButton
          label={maximized ? "Restore panel width" : "Expand panel"}
          icon={maximized ? Minimize2 : Maximize2}
          active={maximized}
          testId="right-panel-maximize"
          size="titlebar"
          onClick={() => toggleMaximized(workspaceId)}
        />
      )}
      <PaneActionButton
        label={open ? "Close panel" : "Open panel"}
        icon={PanelRight}
        active={open}
        testId="right-panel-toggle"
        size="titlebar"
        shortcut="toggleRightPanel"
        onClick={togglePanel}
      />
    </div>
  );
}

function PinnedPresetTile({
  preset,
  onClick,
  testId,
}: {
  preset: TerminalPreset;
  onClick: (e: React.MouseEvent) => void;
  testId: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onClick}
          data-testid={testId}
          aria-label={preset.name}
          className={cn(
            "flex size-7 shrink-0 items-center justify-center text-muted-foreground",
            BAND_CONTROL_RADIUS,
            BAND_CONTROL_HOVER,
          )}
        >
          <PresetIcon icon={preset.icon} className="size-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {preset.name}
      </TooltipContent>
    </Tooltip>
  );
}

function PinnedPresetTiles({ workspace }: { workspace: WorkspaceSnapshot }) {
  const presetStore = usePresetStore();
  const pinnedIds = useTitlebarPinsStore((s) => s.pinnedIds);
  const presets = presetStore?.presets ?? [];
  const chatPresets = presets.filter(
    (p) => p.kind === "chat_agent" && pinnedIds.includes(p.id),
  );
  const pinnedCliPresets = presets.filter(
    (p) => p.kind === "cli" && pinnedIds.includes(p.id),
  );
  const workspaceId = workspace.workspace_id;

  const launchChat = (_preset: TerminalPreset) => () => {
    launchAgentChatPane(workspaceId, null, null, "new_tab").catch((err) => {
      toast.error(`Chat Agent: ${describeError(err)}`);
      console.error("[title-bar] chat favorite launch failed:", err);
    });
  };

  const launchCli = (preset: TerminalPreset) => (e: React.MouseEvent) => {
    const mode = e.shiftKey ? "split_pane" : "new_tab";
    const modelSelection = preset.launch_config?.model_selection ?? null;
    applyPreset(workspaceId, preset.id, mode, null, modelSelection).catch(
      (err) => {
        toast.error(`${preset.name}: ${describeError(err)}`);
        console.error("[title-bar] pinned preset launch failed:", err);
      },
    );
  };

  if (chatPresets.length === 0 && pinnedCliPresets.length === 0) return null;

  return (
    <>
      {chatPresets.map((preset) => (
        <PinnedPresetTile
          key={preset.id}
          preset={preset}
          onClick={launchChat(preset)}
          testId={`titlebar-favorite-${preset.id}`}
        />
      ))}
      {pinnedCliPresets.map((preset) => (
        <PinnedPresetTile
          key={preset.id}
          preset={preset}
          onClick={launchCli(preset)}
          testId={`titlebar-pin-${preset.id}`}
        />
      ))}
    </>
  );
}

function TitleBarWorkspaceSlots() {
  const workspace = useActiveWorkspace();
  const homeDir = useHomeDir();
  if (!workspace) return null;
  const projectName = projectDisplayName(resolveProjectRoot(workspace), homeDir);
  const soleTabId = workspace.tabs.length === 1 ? workspace.tabs[0].tab_id : null;
  return (
    <div
      className="flex min-w-0 items-center gap-1.5 pl-4.5"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <TitleBarHeading
        key={`${workspace.workspace_id}/${soleTabId ?? ""}`}
        workspace={workspace}
        projectName={projectName}
      />
      <div className="flex min-w-0 items-center gap-0.5 pl-1">
        {workspace.tabs.length > 1 && <TitleBarTabs workspace={workspace} />}
        <AgentLauncher workspace={workspace} />
        <PinnedPresetTiles workspace={workspace} />
      </div>
    </div>
  );
}

function useDraftProjectName(draft: ChatDraft | null): string | null {
  const homeDir = useHomeDir();
  const workspaceRoot = useAppStore((s) => {
    if (draft?.target.kind !== "existing_workspace") return null;
    const id = draft.target.workspaceId;
    const ws = s.appState?.workspaces.find((w) => w.workspace_id === id);
    return ws ? resolveProjectRoot(ws) : null;
  });
  if (!draft) return null;
  switch (draft.target.kind) {
    case "home":
      return "Home";
    case "project":
      return projectDisplayName(draft.target.projectPath, homeDir);
    case "existing_workspace":
      return workspaceRoot ? projectDisplayName(workspaceRoot, homeDir) : null;
  }
}

function TitleBarDraftSlots() {
  const draft = useChatDraftStore(selectActiveDraft);
  const projectName = useDraftProjectName(draft);
  if (!draft) return null;
  return (
    <div
      className="flex min-w-0 items-center gap-1.5 pl-4.5"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div
        data-testid="titlebar-draft-tab"
        className="flex min-w-0 items-center gap-2.5 text-body-sm"
      >
        {projectName && (
          <>
            <span className="max-w-48 shrink-0 truncate text-subtle-foreground">
              {projectName}
            </span>
            <span aria-hidden className="shrink-0 text-line-strong">
              /
            </span>
          </>
        )}
        <span className="truncate text-body font-semibold text-foreground">New chat</span>
      </div>
      <div className="flex items-center pl-1">
        <DraftAgentLauncher draft={draft} />
      </div>
    </div>
  );
}

interface TitleBarProps {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
}

const COLLAPSED_RAIL_MAX_WIDTH = 64;

export function TitleBar({ sidebarOpen, onToggleSidebar }: TitleBarProps) {
  const pluginWidth = useTitlebarActionsWidth();
  const activeWorkspaceId = useActiveWorkspaceId();
  // Called unconditionally (Rules of Hooks) even though only the GUI-chrome
  // branch below renders the sidebar-matched left cluster that consumes it.
  const sidebarGapWidth = useSidebarGapWidth();

  // GUI chrome renders for a real workspace when the Agent
  // Chat Beta is on; a live lazy-creation draft renders the same h-10
  // shell with draft slots instead (mutually exclusive predicates — see
  // the hook doc comments). Shared with other GUI-mode-only surfaces via
  // `useGuiChrome`.
  const guiChrome = useGuiChrome();
  const draftGuiChrome = useDraftGuiChrome();
  const rightPanelWidth = useUIStore((s) =>
    resolveRightPanelWidth(s.rightPanelWidth, s.rightPanelRowWidth ?? 0),
  );
  const activeWorkspacePanelOpen = useUIStore((s) =>
    activeWorkspaceId
      ? (s.rightPanelTabs[activeWorkspaceId] ?? null) !== null
      : false,
  );
  const rightPanelMaximized = useUIStore((s) => s.rightPanelMaximized);
  const pageOpen = useUIStore((s) => selectUtilityPage(s) !== null);
  const rightPanelRowWidth = useUIStore((s) => s.rightPanelRowWidth);
  const rightPanelOpen = guiChrome && activeWorkspacePanelOpen;
  const panelMaximized = rightPanelOpen && rightPanelMaximized;
  const remoteClient = isRemoteClient();
  const remPx = useRootFontPx();
  const resourceMonitorShown = useSyncedSettingsStore(selectShowResourceMonitor);
  const panelBandWidth = panelMaximized
    ? rightPanelRowWidth > 0
      ? rightPanelRowWidth
      : rightPanelWidth
    : rightPanelWidth;
  const normalBandRightInset = rightPanelOpen
    ? panelBandWidth + 8
    : guiChrome
      ? topRightReserve(remoteClient, {
          panelOpen: false,
          monitor: resourceMonitorShown,
          remPx,
        })
      : remoteClient
        ? 6
        : 104;
  const bandRightInset = pluginWidth > 0
    ? Math.max(normalBandRightInset, topRightReserve(remoteClient, { panelOpen: rightPanelOpen, monitor: resourceMonitorShown, remPx }) + pluginWidth)
    : normalBandRightInset;

  if (!guiChrome && !draftGuiChrome) {
    return (
      <div
        data-tauri-drag-region
        className="relative flex h-9 w-full shrink-0 items-center justify-between border-b border-line bg-sidebar"
      >
        <div className="flex items-center gap-1 pl-2">
          <SidebarToggleButton open={sidebarOpen} onToggle={onToggleSidebar} />
        </div>

        <div className="flex items-center gap-1.5 pr-0.5">
          <TitlebarActions />
          <ResourceMonitor />
          <IdeLauncher />
          <WindowControls />
          {isRemoteClient() && <RemoteConnectionChip />}
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="floating-titlebar"
      className="pointer-events-none absolute inset-x-0 top-0 z-30 h-10"
    >
      {/* The unoccupied top edge remains a native drag target. The floating
          islands below sit above it and opt back into pointer events.

          Desktop only, and it stops at the right panel's left edge. The
          panel's tab row now lives *in* this band rather than 40px below
          it, so a full-width layer would sit on top of every tab, the `+`
          and the pane actions. The panel supplies its own drag surface in
          the gap after its tabs (see `pane-tab-strip.tsx`). On the web
          remote client the layer is dropped entirely: there
          `data-tauri-drag-region` does nothing at all, so it would be a
          pure 40px pointer sink that also ate wheel events over the
          transcript. */}
      {!remoteClient && (
        <div
          data-testid="titlebar-drag-layer"
          data-tauri-drag-region
          className="pointer-events-auto absolute inset-y-0 left-0"
          style={
            panelMaximized || pageOpen
              ? { width: `${sidebarGapWidth}px` }
              : {
                  right: rightPanelOpen
                    ? `${panelBandWidth + RIGHT_PANEL_RESIZER_REACH}px`
                    : 0,
                }
          }
        />
      )}

      <div
        data-testid="titlebar-sidebar-cluster"
        className="pointer-events-auto absolute top-1 z-10 flex h-8 items-center"
        style={{
          left: `${
            sidebarGapWidth <= COLLAPSED_RAIL_MAX_WIDTH
              ? Math.max(6, (sidebarGapWidth - 28) / 2)
              : 6
          }px`,
        }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <SidebarToggleButton open={sidebarOpen} onToggle={onToggleSidebar} />
      </div>

      <div
        data-testid="titlebar-floating-band"
        className={cn(
          "absolute top-1 z-10 flex h-8 min-w-0 items-center gap-2",
          (panelMaximized || pageOpen) && "hidden",
        )}
        style={{
          left: `${sidebarGapWidth + 6}px`,
          right: `${bandRightInset}px`,
        }}
      >
        <div
          data-testid="titlebar-workspace-island"
          className="pointer-events-auto flex h-8 min-w-0 items-center"
          onPointerDown={(e) => e.stopPropagation()}
        >
          {guiChrome ? <TitleBarWorkspaceSlots /> : <TitleBarDraftSlots />}
        </div>

        <div
          data-testid="titlebar-drag-gap"
          data-tauri-drag-region={remoteClient ? undefined : true}
          className={cn(
            "min-w-16 flex-1 self-stretch",
            remoteClient ? "pointer-events-none" : "pointer-events-auto",
          )}
        />

        <div
          data-testid="titlebar-action-island"
          className={cn(
            "pointer-events-auto flex h-8 shrink-0 items-center",
            guiChrome ? "gap-1" : "gap-0.5",
          )}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {guiChrome && activeWorkspaceId && (
            <RunButton key={activeWorkspaceId} workspaceId={activeWorkspaceId} variant="titlebar" />
          )}
          {!guiChrome && <ResourceMonitor />}
          {remoteClient && <RemoteConnectionChip compact />}
        </div>
      </div>

      <TitlebarActions floating className="fixed top-1 z-40 h-8 rounded-md bg-card" style={{ right: panelClusterRight(remoteClient, remPx) - 4 }} />

      {guiChrome && activeWorkspaceId && !pageOpen && (
        <RightPanelChromeCluster workspaceId={activeWorkspaceId} remPx={remPx} pluginWidth={pluginWidth} />
      )}

      {guiChrome && activeWorkspaceId && !pageOpen && !panelMaximized && (
        <WorkspaceDetailsHost
          workspaceId={activeWorkspaceId}
          rightInset={rightPanelOpen ? panelBandWidth : 0}
          edgeGap={(10 * remPx) / 16}
          remPx={remPx}
          columnWidth={
            (rightPanelRowWidth > 0
              ? rightPanelRowWidth
              : (typeof window === "undefined" ? 0 : window.innerWidth) - sidebarGapWidth) -
            (rightPanelOpen ? panelBandWidth : 0)
          }
        />
      )}

      {!remoteClient && (
        <div className="pointer-events-auto absolute right-1 top-1 z-10 flex h-8 items-center">
          <div className="overflow-hidden rounded-md">
            <WindowControls />
          </div>
        </div>
      )}
    </div>
  );
}
