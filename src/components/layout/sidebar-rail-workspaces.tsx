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

/** Two letters that tell sibling workspaces of one project apart on the
 *  rail, where they would otherwise share an identical project avatar:
 *  the initials of the title's first two words, or its first two letters. */
export function workspaceMonogram(title: string): string {
  const words = title.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const letters =
    words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "").slice(0, 2);
  return letters.toUpperCase();
}

/** One active workspace as a 32px avatar button in the collapsed rail. Owns
 *  its own appearance load (per-item hook) and a live status subscription so
 *  its corner symbol stays current while the sidebar is collapsed. Clicking
 *  activates the workspace without expanding the sidebar. */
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
  /** The Alt+digit that jumps here, shown while the jump modifier is held. */
  jumpHint: number | null;
  /** Another rail item shares this project, so the avatar alone is ambiguous. */
  showMonogram: boolean;
  /** The device this thread runs on, or null for this machine. */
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

  // Rail parity with the expanded inbox's background recede: a button whose
  // agent is quietly working, or that is idle and already read, is not asking
  // for anything yet, so it sits back and lets the needs-you / done-review /
  // unread buttons be the bright ones. Hover restores it in full. Unread is
  // the pure stamp predicate the inbox derives from — the rail carries no
  // unread affordance of its own and no manual override, hence `false`; and
  // it has no "Woke" concept at all, so there is nothing to skip for.
  const unread = isWorkspaceUnread(
    workspace.last_active_at,
    workspace.last_visited_at,
    false,
  );
  const receded =
    !isActive &&
    !unread &&
    (status === "working" || status === "monitoring" || status === null);

  // The status symbol and the pin are visual only; the button's name has to
  // say the same things for a screen reader. Idle shows no symbol.
  const label = [
    workspace.title,
    status && STATUS_LABEL[status],
    workspace.pinned_at != null && "pinned",
  ]
    .filter(Boolean)
    .join(", ");

  // Collapsed to an avatar, two workspaces of one project would look
  // identical, so siblings carry a monogram of their own title; the hover
  // card still holds the full details.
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
            // shrink-0: the rail is a scrolling flex column, and without it a
            // long list squeezes every button down to its avatar.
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
          {/* The one corner nothing else claims (the pin, the sibling
              monogram and the status take the other three), so a device
              thread still reads as one while collapsed. */}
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
          {/* The workspace's status symbol in the top corner, on a disc of
              the sidebar so it reads over the avatar. The button's label
              carries the word. */}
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

/**
 * Collapsed (icon-rail) rendering of the workspace inbox: a centered vertical
 * strip with one avatar button per visible workspace, in the same order as the
 * expanded inbox. Visible means active (neither settled nor snoozed) OR pinned
 * — a pin is a visibility override, so a pinned workspace keeps its rail button
 * even while parked, exactly as it keeps its card in the expanded list. Pinned
 * buttons lead, matching the expanded inbox's pinned block. The repo filter
 * never applies here (the rail always shows every visible workspace), and each
 * button's corner symbol mirrors that workspace's own agent status so activity
 * stays visible while collapsed.
 */
export function SidebarRailWorkspaces() {
  // Narrow subscriptions, not the whole snapshot (same reasoning as the
  // expanded inbox): the top-level `appState` reference moves on EVERY
  // snapshot and delta commit, so subscribing to it re-rendered the whole
  // rail on each backend tick. `workspaces` keeps its identity across
  // git/port/status deltas and structurally-shared snapshots, and "has the
  // first snapshot landed" is all the prune effect actually needs.
  const workspaces = useAppStore((s) => s.appState?.workspaces);
  const appStateLoaded = useAppStore((s) => s.appState !== null);
  const allWorkspaces = useMemo(() => workspaces ?? [], [workspaces]);
  // Pending-aware so the highlight moves in the click's own task, before the
  // backend snapshot lands.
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

  // Same prune the expanded inbox runs: drop persisted entries whose workspace
  // vanished (archived / deleted). Mirrored here so a session spent entirely
  // in the collapsed rail still trims the blob.
  useEffect(() => {
    if (!loaded || !appStateLoaded) return;
    prune(new Set(allWorkspaces.map((w) => w.workspace_id)));
  }, [loaded, appStateLoaded, allWorkspaces, prune]);

  // workspace_id → project identity, from the same grouping pipeline the
  // expanded inbox uses (dedup'd names, Home labeling, host suffixes).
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

  // Both parking lifecycles hide a workspace here, exactly as they do in the
  // expanded inbox. Excluding only `settled` would let a snoozed workspace
  // keep its rail button — the deferred work the user just pushed out of
  // sight would still be sitting there, which is the whole gesture undone.
  const parkedIds = useMemo(
    () => new Set([...settled.map((e) => e.id), ...snoozed.map((e) => e.id)]),
    [settled, snoozed],
  );

  // …with the inbox's two exceptions. A **pinned** workspace never hides: the
  // pin is a durable visibility override that outranks either shelf, and a
  // rail that dropped it would contradict the expanded list one Ctrl+B away.
  // And the workspace the user is *in* never hides either, whichever shelf it
  // is parked on — the expanded inbox force-renders its row; here the button's
  // selection fill is the only "you are here" the collapsed sidebar has, and
  // dropping it would leave the rail claiming the user is nowhere.
  //
  // Order: the pinned block leads (mirroring the expanded inbox's pinned cards
  // above the hairline), then the shared presentation ranks and newest-first
  // fallback. The rail continues to omit Activity's Wrapping up partition.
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

  // While collapsed, the rail is what Alt+1..9 count through: publish its
  // buttons in on-screen order, exactly as the expanded inbox publishes its
  // cards, so the jump keys keep working with the sidebar folded away.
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

/**
 * The collapsed rail's count of workspaces that need you: a
 * pinned chip above the avatars counting the workspaces waiting on the user.
 * A corner symbol is easy to miss in a column of avatars; this is not. Each
 * click (or Ctrl+Shift+J) moves to the next one, longest-waiting first.
 */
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
