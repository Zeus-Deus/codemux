import { remoteWorkspaces } from "@/environments/remote-workspaces";
import { useEnvironmentsStore } from "@/environments/store";
import { getWorkspaceStatus } from "@/lib/pane-status";
import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";
import { selectActiveWorkspaceId, useAppStore } from "@/stores/app-store";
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

function inboxCard(workspaceId: string): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLElement>(
    `[data-inbox-card="${CSS.escape(workspaceId)}"]`,
  );
}

/** The last jump that landed on another machine's workspace. Such a jump
 *  cannot activate its target, so this is what lets the next press walk on
 *  from it, for as long as the user stays on the workspace they jumped from. */
let lastRemoteJump: { id: string; from: string | null } | null = null;

function needsYouQueue() {
  const store = useAppStore.getState();
  const activeId = selectActiveWorkspaceId(store);
  // Another machine's workspace cannot be opened from here yet, so a jump to
  // one scrolls to its sidebar card. Only blockers whose card is on screen
  // are reachable; the collapsed rail and a project filter hide the rest.
  const remoteIds = remoteWorkspaces(
    Object.values(useEnvironmentsStore.getState().environments),
  )
    .filter((r) => r.status === "permission")
    .map((r) => r.workspace.workspace_id)
    .filter((id) => inboxCard(id) !== null);
  const ids = needsYouWorkspaceIds(
    store.appState?.workspaces ?? [],
    store.appState?.pane_statuses ?? {},
    useSidebarDensityStore.getState().statusSince,
    remoteIds,
  );
  const current =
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
    try {
      inboxCard(target)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    } catch {
      /* jsdom / unsupported */
    }
    return true;
  }
  lastRemoteJump = null;
  activateWorkspaceInteraction(target).catch(console.error);
  return true;
}
