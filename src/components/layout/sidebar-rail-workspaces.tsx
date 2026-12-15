import { useEffect, useMemo } from "react";
import { useRemoteWorkspaces } from "@/environments/remote-workspaces";
import { orderInboxWorkspaces } from "./sidebar-inbox-order";
import { ProjectAvatar } from "@/components/ui/project-avatar";
import { WorkspaceHoverCard } from "./workspace-hover-card";
import {
  selectActiveWorkspaceId,
  useAppStore,
  useHomeDir,
  useProjectGroupedWorkspaces,
} from "@/stores/app-store";
import { useHosts } from "@/stores/hosts-store";
import { useSidebarInboxStore } from "@/stores/sidebar-inbox-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { isWorkspaceUnread } from "./sidebar-inbox";
import { workspaceDeviceName } from "./sidebar-inbox-card";
import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";
import { getWorkspaceStatus, STATUS_LABEL } from "@/lib/pane-status";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { Kbd } from "@/components/ui/kbd";
import { useProjectAppearance } from "./use-project-appearance";
import { cn } from "@/lib/utils";
import type { WorkspaceSnapshot } from "@/tauri/types";
import { Pin, Server } from "lucide-react";
import {
  buildSidebarDraftCatalog,
  SidebarRailDrafts,
} from "./sidebar-draft-block";
import { MAX_JUMP_HINTS, setJumpTargets } from "./sidebar-inbox-jump";
import { useJumpHintsVisible } from "./use-jump-hints-visible";
import { jumpToNextNeedsYou, remoteNeedsYouWorkspaceIds } from "@/lib/needs-you";
import { useResolvedKeybinds } from "@/hooks/use-resolved-keybinds";
import { formatKeyCombo } from "@/components/ui/menu-chrome";

interface RailItemRepo {
  name: string;
  path: string;
}

export function workspaceMonogram(title: string): string {
  const words = title.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const letters =
    words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "").slice(0, 2);
  return letters.toUpperCase();
}

function RailWorkspaceItem({
  workspace,
  repo,
  isActive,
  jumpHint,
  showMonogram,
  deviceName,
}: {
  workspace: WorkspaceSnapshot;
  repo: RailItemRepo;
  isActive: boolean;
  jumpHint: number | null;
  showMonogram: boolean;
  deviceName: string | null;
}) {
  const { customColor, imageUrl, imageVersion } = useProjectAppearance(
    repo.path,
  );
  const status = useAppStore((s) =>
    s.appState
      ? getWorkspaceStatus(workspace.surfaces, s.appState.pane_statuses)
      : null,
  );

  const handleClick = () => {
    activateWorkspaceInteraction(workspace.workspace_id).catch(console.error);
  };

  const unread = isWorkspaceUnread(
    workspace.last_active_at,
    workspace.last_visited_at,
    false,
  );
  const receded =
    !isActive &&
    !unread &&
    (status === "working" || status === "monitoring" || status === null);

  const label = [
    workspace.title,
    status && STATUS_LABEL[status],
    workspace.pinned_at != null && "pinned",
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <WorkspaceHoverCard workspace={workspace} repo={repo} status={status}>
        <button
          type="button"
          data-rail-ws={workspace.workspace_id}
          data-active={isActive ? "true" : undefined}
          onClick={handleClick}
          aria-label={label}
          aria-current={isActive ? "page" : undefined}
          className={cn(
            "relative flex size-8 shrink-0 items-center justify-center rounded-control",
            "transition-[background-color,opacity] duration-150",
            isActive ? "bg-sel" : "hover:bg-sel",
            receded && "opacity-70 hover:opacity-100",
          )}
        >
          <ProjectAvatar
            name={repo.name}
            color={customColor}
            imageUrl={imageUrl}
            cacheBust={imageVersion}
            size="lg"
            shape="square"
          />
          {showMonogram && (
            <span
              aria-hidden
              data-rail-monogram
              className="absolute bottom-0 right-0 rounded-sm bg-sidebar px-0.5 py-px font-mono text-micro font-semibold leading-none text-muted-foreground"
            >
              {workspaceMonogram(workspace.title)}
            </span>
          )}
          {workspace.pinned_at != null && (
            <Pin
              role="img"
              aria-label="Pinned workspace"
              className="absolute bottom-0 left-0 size-3 rounded-sm bg-sidebar p-px text-muted-foreground"
            />
          )}
          {deviceName && (
            <span
              role="img"
              aria-label={`Runs on ${deviceName}`}
              title={`Runs on ${deviceName}`}
              className="absolute left-0 top-0 flex size-3 rounded-sm bg-sidebar p-px text-muted-foreground"
            >
              <Server aria-hidden className="size-full" />
            </span>
          )}
          {status && (
            <span
              aria-hidden
              data-rail-status={status}
              className="absolute right-0 top-0 flex size-3.5 items-center justify-center rounded-full bg-sidebar"
            >
              <StatusSymbol status={status} size="sm" labelled={false} />
            </span>
          )}
          {jumpHint != null && (
            <Kbd
              aria-hidden="true"
              data-rail-jump-hint
              className="absolute -bottom-1 -right-1 h-3.5 min-w-3.5 justify-center rounded-sm bg-sidebar px-0.5 text-micro leading-none text-foreground tabular-nums animate-in fade-in-0 duration-100 motion-reduce:animate-none"
            >
              {jumpHint}
            </Kbd>
          )}
        </button>
    </WorkspaceHoverCard>
  );
}

export function SidebarRailWorkspaces() {
  const workspaces = useAppStore((s) => s.appState?.workspaces);
  const appStateLoaded = useAppStore((s) => s.appState !== null);
  const allWorkspaces = useMemo(() => workspaces ?? [], [workspaces]);
  const selectedWorkspaceId = useAppStore(selectActiveWorkspaceId) ?? "";
  const activeDraftId = useChatDraftStore((s) => s.activeDraftId);
  const activeWorkspaceId = activeDraftId ? "" : selectedWorkspaceId;
  const homeDir = useHomeDir();
  const hosts = useHosts();
  const projectGroups = useProjectGroupedWorkspaces(
    allWorkspaces,
    homeDir,
    hosts,
  );
  const sidebarDraftCatalog = useMemo(
    () => buildSidebarDraftCatalog(projectGroups, homeDir),
    [projectGroups, homeDir],
  );

  const load = useSidebarInboxStore((s) => s.load);
  const loaded = useSidebarInboxStore((s) => s.loaded);
  const settled = useSidebarInboxStore((s) => s.settled);
  const snoozed = useSidebarInboxStore((s) => s.snoozed);
  const inboxOrder = useSidebarInboxStore((s) => s.order);
  const pinOverrides = useSidebarInboxStore((s) => s.pinOverrides);
  const reconcilePins = useSidebarInboxStore((s) => s.reconcilePins);
  useEffect(() => { if (appStateLoaded) reconcilePins(allWorkspaces); }, [allWorkspaces, appStateLoaded, reconcilePins, pinOverrides]);
  const prune = useSidebarInboxStore((s) => s.prune);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!loaded || !appStateLoaded) return;
    prune(new Set(allWorkspaces.map((w) => w.workspace_id)));
  }, [loaded, appStateLoaded, allWorkspaces, prune]);

  const repoByWorkspace = useMemo(() => {
    const map = new Map<string, RailItemRepo>();
    for (const group of projectGroups) {
      for (const ws of group.workspaces) {
        map.set(ws.workspace_id, {
          name: group.projectName,
          path: group.projectPath,
        });
      }
    }
    return map;
  }, [projectGroups]);

  const parkedIds = useMemo(
    () => new Set([...settled.map((e) => e.id), ...snoozed.map((e) => e.id)]),
    [settled, snoozed],
  );

  const ranked = orderInboxWorkspaces(allWorkspaces.map((ws) => {
    const pinned = pinOverrides[ws.workspace_id];
    return pinned === undefined || pinned === (ws.pinned_at != null) ? ws
      : { ...ws, pinned_at: pinned ? 0 : null };
  }), inboxOrder);
  const railWorkspaces = ranked
    .filter(
      (ws) =>
        ws.pinned_at != null ||
        !parkedIds.has(ws.workspace_id) ||
        ws.workspace_id === activeWorkspaceId,
    )
    .sort((a, b) => Number(b.pinned_at != null) - Number(a.pinned_at != null))
    .filter((ws) => repoByWorkspace.has(ws.workspace_id));

  const railIdsKey = railWorkspaces.map((ws) => ws.workspace_id).join(" ");
  useEffect(() => {
    setJumpTargets(railIdsKey ? railIdsKey.split(" ") : []);
  }, [railIdsKey]);
  useEffect(() => () => setJumpTargets([]), []);
  const jumpHintsVisible = useJumpHintsVisible();

  const railCountByProject = new Map<string, number>();
  for (const ws of railWorkspaces) {
    const path = repoByWorkspace.get(ws.workspace_id)?.path;
    if (path) railCountByProject.set(path, (railCountByProject.get(path) ?? 0) + 1);
  }

  return (
    <div className="flex flex-1 min-h-0 flex-col items-center">
      <RailNeedsYouChip />
      <div className="no-scrollbar flex w-full flex-1 min-h-0 flex-col items-center gap-1 overflow-y-auto py-1">
        <SidebarRailDrafts catalog={sidebarDraftCatalog} />
        {railWorkspaces.map((ws, index) => {
          const repo = repoByWorkspace.get(ws.workspace_id);
          if (!repo) return null;
          return (
            <RailWorkspaceItem
              key={ws.workspace_id}
              workspace={ws}
              repo={repo}
              isActive={ws.workspace_id === activeWorkspaceId}
              showMonogram={(railCountByProject.get(repo.path) ?? 0) > 1}
              deviceName={workspaceDeviceName(ws.host_id, hosts)}
              jumpHint={
                jumpHintsVisible && index < MAX_JUMP_HINTS ? index + 1 : null
              }
            />
          );
        })}
      </div>
    </div>
  );
}

function RailNeedsYouChip() {
  const localCount = useAppStore((s) => {
    const app = s.appState;
    if (!app) return 0;
    let n = 0;
    for (const ws of app.workspaces) {
      if (getWorkspaceStatus(ws.surfaces, app.pane_statuses) === "permission") n += 1;
    }
    return n;
  });
  const count = localCount + remoteNeedsYouWorkspaceIds(useRemoteWorkspaces()).length;
  const { getKeysForAction } = useResolvedKeybinds();
  if (count === 0) return null;
  const keys = getKeysForAction("jumpToNeedsYou");
  const label = `${count} ${count === 1 ? "workspace needs" : "workspaces need"} you`;
  return (
    <button
      type="button"
      onClick={() => jumpToNextNeedsYou()}
      aria-label={`${label}. Jump to the longest waiting`}
      title={keys ? `${label} (${formatKeyCombo(keys)})` : label}
      data-rail-needs-you
      className={cn(
        "mb-1 flex h-6.5 shrink-0 items-center justify-center gap-1 rounded-control px-1.5",
        "bg-needs-you-soft text-caption font-semibold tabular-nums text-needs-you",
        "transition-colors duration-100 hover:bg-needs-you/20",
      )}
    >
      <StatusSymbol status="needs-you" size="sm" labelled={false} />
      {count}
    </button>
  );
}
