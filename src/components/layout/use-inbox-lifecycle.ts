import { useEffect, useMemo, useRef, useState } from "react";
import { selectActiveWorkspaceId, useAppStore } from "@/stores/app-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useSidebarInboxStore } from "@/stores/sidebar-inbox-store";
import {
  selectSidebarAutoSettleDays,
  useSettingsStore,
} from "@/stores/settings-store";
import { getWorkspaceStatus } from "@/lib/pane-status";
import { useCoarseClock } from "@/lib/use-coarse-clock";
import { prSetSummary, prsDescribeThisCheckout, workspacePrs } from "@/lib/workspace-prs";
import type { ActivePaneStatus, WorkspaceSnapshot } from "@/tauri/types";
import { emitInboxLifecycle as emit } from "./inbox-lifecycle-events";
import {
  clampTimerDelay,
  effectiveActivityAt,
  shouldAutoSettle,
} from "./inbox-lifecycle-rules";

function wake(
  ws: WorkspaceSnapshot | undefined,
  workspaceId: string,
  reason: "activity" | "timer",
): void {
  const wasPinned = ws?.pinned_at != null;
  useSidebarInboxStore.getState().unsnooze(workspaceId, reason);
  emit({ kind: "woke", workspaceId, reason, wasPinned });
}

/** The inbox's durable lifecycle: every effect that persists settled /
 *  snoozed / keep-active / activity state in response to pane statuses or the
 *  clock.
 *
 *  It lives outside both sidebar views on purpose. Only the selected view is
 *  mounted, so when these effects belonged to the Activity view a user who
 *  stayed in Projects silently missed every transition — a settled workspace
 *  that started working was never resurfaced, and once it finished it went
 *  straight back onto the Settled shelf with nothing able to recover it.
 *  Mount this exactly once, somewhere that is always rendered
 *  (both `SidebarWorkspaceList` and `MobileShell` render `<InboxLifecycle />`). Views that want
 *  to animate a transition listen through `subscribeInboxLifecycle`. */
export function useInboxLifecycle(): void {
  const workspaces = useAppStore((s) => s.appState?.workspaces);
  const paneStatuses = useAppStore((s) => s.appState?.pane_statuses);
  const appStateLoaded = useAppStore((s) => s.appState !== null);
  const allWorkspaces = useMemo(() => workspaces ?? [], [workspaces]);
  const activeDraftId = useChatDraftStore((s) => s.activeDraftId);
  const selectedWorkspaceId = useAppStore(selectActiveWorkspaceId) ?? "";
  const activeWorkspaceId = activeDraftId ? "" : selectedWorkspaceId;

  // The inbox and preferences load independently. A slow desktop must
  // not sweep a phone's inbox with the default before "Off" is restored.
  const autoSettleDays = useSettingsStore((s) => s.loaded ? selectSidebarAutoSettleDays(s) : null);

  const load = useSidebarInboxStore((s) => s.load);
  const loaded = useSidebarInboxStore((s) => s.loaded);
  const settled = useSidebarInboxStore((s) => s.settled);
  const snoozed = useSidebarInboxStore((s) => s.snoozed);
  const keepActive = useSidebarInboxStore((s) => s.keepActive);
  const pinOverrides = useSidebarInboxStore((s) => s.pinOverrides);
  const activity = useSidebarInboxStore((s) => s.activity);
  const prune = useSidebarInboxStore((s) => s.prune);

  const now = useCoarseClock(true);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!loaded || !appStateLoaded) return;
    prune(new Set(allWorkspaces.map((w) => w.workspace_id)));
  }, [loaded, appStateLoaded, allWorkspaces, prune]);

  const previousStatusRef = useRef(new Map<string, ActivePaneStatus | null>());

  const workspacesRef = useRef(allWorkspaces);
  useEffect(() => {
    workspacesRef.current = allWorkspaces;
  });

  useEffect(() => {
    if (!loaded || !paneStatuses) return;
    for (const entry of settled) {
      const ws = allWorkspaces.find((w) => w.workspace_id === entry.id);
      if (!ws) continue;
      const status = getWorkspaceStatus(ws.surfaces, paneStatuses);
      if (status === "working" || status === "permission") {
        useSidebarInboxStore.getState().unsettle(entry.id, "activity");
        emit({ kind: "resurfaced", workspaceId: entry.id });
      }
    }
  }, [loaded, paneStatuses, settled, allWorkspaces]);

  useEffect(() => {
    if (!loaded || !paneStatuses) return;
    for (const entry of snoozed) {
      const ws = allWorkspaces.find((w) => w.workspace_id === entry.id);
      if (!ws) continue;
      const status = getWorkspaceStatus(ws.surfaces, paneStatuses);
      if (status === "working" || status === "permission") {
        wake(ws, entry.id, "activity");
      }
    }
  }, [loaded, paneStatuses, snoozed, allWorkspaces]);

  const [wakeNonce, setWakeNonce] = useState(0);

  useEffect(() => {
    if (!loaded) return;
    const nowMs = Date.now();
    for (const entry of snoozed) {
      if (nowMs < entry.until) continue;
      const ws = workspacesRef.current.find((w) => w.workspace_id === entry.id);
      wake(ws, entry.id, "timer");
    }
  }, [loaded, snoozed, now, wakeNonce]);

  useEffect(() => {
    if (!loaded || snoozed.length === 0) return;
    let soonest = Infinity;
    for (const entry of snoozed) soonest = Math.min(soonest, entry.until);
    if (!Number.isFinite(soonest)) return;
    const timer = window.setTimeout(
      () => setWakeNonce((n) => n + 1),
      clampTimerDelay(soonest - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [loaded, snoozed, wakeNonce]);

  useEffect(() => {
    if (!loaded || !paneStatuses) return;
    const noteActivity = useSidebarInboxStore.getState().noteActivity;
    const at = Date.now();
    const presentIds = new Set<string>();
    for (const ws of allWorkspaces) {
      presentIds.add(ws.workspace_id);
      const status = getWorkspaceStatus(ws.surfaces, paneStatuses);
      const hadPrevious = previousStatusRef.current.has(ws.workspace_id);
      const previousStatus = previousStatusRef.current.get(ws.workspace_id);
      const newAgentActivity =
        status !== null && hadPrevious && previousStatus !== status;
      previousStatusRef.current.set(ws.workspace_id, status);
      const isActiveWs = ws.workspace_id === activeWorkspaceId;
      const unseen = activity[ws.workspace_id] === undefined;
      if (status === null && !isActiveWs && !unseen) continue;
      const stamp =
        status !== null || isActiveWs ? at : ws.last_active_at ?? at;
      noteActivity(ws.workspace_id, stamp, { clearPin: newAgentActivity });
    }
    for (const id of previousStatusRef.current.keys()) {
      if (!presentIds.has(id)) previousStatusRef.current.delete(id);
    }
  }, [loaded, paneStatuses, allWorkspaces, activeWorkspaceId, activity, now]);

  useEffect(() => {
    if (!loaded || !paneStatuses) return;
    const store = useSidebarInboxStore.getState();
    const settledSet = new Set(settled.map((e) => e.id));
    const snoozedSet = new Set(snoozed.map((e) => e.id));
    for (const ws of allWorkspaces) {
      const id = ws.workspace_id;
      if (pinOverrides[id] ?? (ws.pinned_at != null)) continue;
      if (settledSet.has(id) || snoozedSet.has(id)) continue;
      if (keepActive[id] === true) continue;
      const status = getWorkspaceStatus(ws.surfaces, paneStatuses);
      const prs = workspacePrs(ws);
      const prState = prSetSummary(prs).state;
      const stamp = effectiveActivityAt(ws.last_active_at, activity[id]);
      if (
        shouldAutoSettle(
          prState,
          status,
          stamp,
          now,
          keepActive[id] === "wrapping" ? null : autoSettleDays,
          prsDescribeThisCheckout(prs, ws.git_branch),
        )
      ) {
        store.settle(id, ws.last_active_at ?? undefined);
        emit({ kind: "auto-settled", workspaceId: id });
      }
    }
  }, [
    loaded,
    paneStatuses,
    allWorkspaces,
    settled,
    snoozed,
    keepActive,
    pinOverrides,
    activity,
    autoSettleDays,
    now,
  ]);
}

export function InboxLifecycle(): null {
  useInboxLifecycle();
  return null;
}
