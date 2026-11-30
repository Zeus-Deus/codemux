import { useSidebarViewStore } from "@/components/layout/sidebar-view-store";
import { remoteWorkspaces, type RemoteWorkspace } from "@/environments/remote-workspaces";
import { useEnvironmentsStore, type EnvironmentView } from "@/environments/store";
import { getWorkspaceStatus } from "@/lib/pane-status";
import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";
import { selectActiveWorkspaceId, useAppStore } from "@/stores/app-store";
import { useSidebarInboxStore } from "@/stores/sidebar-inbox-store";
import {
  useSidebarDensityStore,
  type StatusMark,
} from "@/stores/sidebar-density-store";
import type { PaneStatus, WorkspaceSnapshot } from "@/tauri/types";

/**
 * Order blocked items oldest-blocked first, by each one's `permission` mark in
 * the sidebar density store: the agent stuck longest is the one to unblock
 * first. An item with no mark yet ranks as newest (it just started blocking as
 * far as we can tell); ties keep the input order.
 */
function sortOldestBlockedFirst<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  statusSince: Readonly<Record<string, StatusMark>>,
): T[] {
  return items
    .map((item, index) => {
      const mark = statusSince[idOf(item)];
      return {
        item,
        index,
        blockedAt: mark?.status === "permission" ? mark.at : Number.POSITIVE_INFINITY,
      };
    })
    .sort(
      // `Infinity - Infinity` is NaN; NaN and 0 both fall through `||` to the
      // stable input-order tie-break.
      (a, b) => a.blockedAt - b.blockedAt || a.index - b.index,
    )
    .map(({ item }) => item);
}

/** Every workspace waiting on the user, oldest-blocked first. `remoteIds`
 *  are blocked workspaces on the account's other machines, ranked in the
 *  same queue. */
export function needsYouWorkspaceIds(
  workspaces: readonly WorkspaceSnapshot[],
  paneStatuses: Readonly<Record<string, PaneStatus>>,
  statusSince: Readonly<Record<string, StatusMark>>,
  remoteIds: readonly string[] = [],
): string[] {
  const local = workspaces
    .filter((ws) => getWorkspaceStatus(ws.surfaces, paneStatuses) === "permission")
    .map((ws) => ws.workspace_id);
  return sortOldestBlockedFirst([...remoteIds, ...local], (id) => id, statusSince);
}

/**
 * Where "jump to the next workspace that needs you" lands: the longest-waiting
 * one, or, when the user is already on a blocked workspace, the one after it
 * so repeated presses walk the whole list. Null when there is nowhere else to
 * go.
 */
export function nextNeedsYouTarget(
  ids: readonly string[],
  currentId: string | null,
): string | null {
  if (ids.length === 0) return null;
  const at = currentId ? ids.indexOf(currentId) : -1;
  const target = at === -1 ? ids[0] : ids[(at + 1) % ids.length];
  return target === currentId ? null : target;
}

export function remoteNeedsYouWorkspaceIds(rows: readonly RemoteWorkspace[]): string[] {
  return rows
    .filter((row) => row.status === "permission")
    .map((row) => row.workspace.workspace_id);
}

/** Observe every remote snapshot, including transitions between React renders. */
export function trackRemoteNeedsYou(): () => void {
  const { observeStatus } = useSidebarDensityStore.getState();
  let blocked = new Set<string>();
  const update = (environments: Record<string, EnvironmentView>) => {
    const next = new Set<string>();
    for (const { workspace, machine, status } of remoteWorkspaces(Object.values(environments))) {
      const id = workspace.workspace_id;
      if (status === "permission") {
        observeStatus(id, "permission");
        next.add(id);
      } else if (!machine.live && blocked.has(id)) {
        // A dropped connection says nothing about whether the agent unblocked.
        next.add(id);
      }
    }
    for (const id of blocked) {
      if (!next.has(id) && useSidebarDensityStore.getState().statusSince[id]?.status === "permission") {
        observeStatus(id, null);
      }
    }
    blocked = next;
  };
  update(useEnvironmentsStore.getState().environments);
  return useEnvironmentsStore.subscribe((state, previous) => {
    if (state.environments !== previous.environments) update(state.environments);
  });
}

/** The last jump that landed on another machine's workspace. Such a jump
 *  cannot activate its target, so this is what lets the next press walk on
 *  from it, for as long as the user stays on the workspace they jumped from. */
let lastRemoteJump: { id: string; from: string | null } | null = null;

function needsYouQueue() {
  const store = useAppStore.getState();
  const activeId = selectActiveWorkspaceId(store);
  const remoteIds = useSidebarInboxStore.getState().remoteJumpAvailable
    ? remoteNeedsYouWorkspaceIds(remoteWorkspaces(Object.values(useEnvironmentsStore.getState().environments)))
    : [];
  const ids = needsYouWorkspaceIds(
    store.appState?.workspaces ?? [],
    store.appState?.pane_statuses ?? {},
    useSidebarDensityStore.getState().statusSince,
    remoteIds,
  );
  // A lone remote blocker remains a jump target so the user can reveal its
  // row again after moving away from Activity.
  const current =
    ids.length > 1 &&
    lastRemoteJump &&
    lastRemoteJump.from === activeId &&
    remoteIds.includes(lastRemoteJump.id)
      ? lastRemoteJump.id
      : activeId;
  return { target: nextNeedsYouTarget(ids, current), remoteIds, activeId };
}

/** Whether the jump has somewhere to go. */
export function canJumpToNextNeedsYou(): boolean {
  return needsYouQueue().target !== null;
}

/** Go to the next workspace that needs the user: activate it, or, for one on
 *  another machine, scroll its sidebar card into view. False when none does,
 *  or the user is already on the only one. */
export function jumpToNextNeedsYou(): boolean {
  const { target, remoteIds, activeId } = needsYouQueue();
  if (!target) return false;
  if (remoteIds.includes(target)) {
    lastRemoteJump = { id: target, from: activeId };
    useSidebarViewStore.getState().setView("activity");
    useSidebarInboxStore.getState().setRemoteJumpId(target);
    return true;
  }
  lastRemoteJump = null;
  useSidebarInboxStore.getState().setRemoteJumpId(null);
  activateWorkspaceInteraction(target).catch(console.error);
  return true;
}
