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
      (a, b) => a.blockedAt - b.blockedAt || a.index - b.index,
    )
    .map(({ item }) => item);
}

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
  const current =
    ids.length > 1 &&
    lastRemoteJump &&
    lastRemoteJump.from === activeId &&
    remoteIds.includes(lastRemoteJump.id)
      ? lastRemoteJump.id
      : activeId;
  return { target: nextNeedsYouTarget(ids, current), remoteIds, activeId };
}

export function canJumpToNextNeedsYou(): boolean {
  return needsYouQueue().target !== null;
}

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
