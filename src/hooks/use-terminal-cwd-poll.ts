/**
 * Poll `/proc/<pid>/cwd` for terminal sessions whose shell doesn't report
 * OSC 7, so the pane header's cwd hint works without shell integration.
 *
 * Mounted once at the app root — a single interval and a single batched IPC
 * call covers every pane, rather than one timer per terminal.
 *
 * The request set is deliberately narrow. Each tick asks only about:
 *
 * - the **active workspace's** sessions, since `workspace-main.tsx` renders
 *   only that workspace's pane tree — a background workspace's header isn't
 *   on screen, and its cwd is re-polled within one interval of being shown;
 * - sessions **not** already reporting via OSC 7, which are strictly better
 *   served by the push path. A fully shell-integrated setup therefore sends
 *   an empty set and the tick short-circuits before touching IPC at all.
 *
 * Polling also stops entirely while the window is hidden — a background
 * window has no visible header to update.
 */
import { useEffect } from "react";
import { selectActiveWorkspaceId, useAppStore } from "@/stores/app-store";
import { useTerminalCwdStore } from "@/stores/terminal-cwd-store";
import { terminalSessionCwds } from "@/tauri/commands";
import type { AppStateSnapshot, PaneNodeSnapshot } from "@/tauri/types";

const POLL_INTERVAL_MS = 2000;

function collectSessionIds(node: PaneNodeSnapshot, out: string[]): void {
  if (node.kind === "terminal") {
    out.push(node.session_id);
    return;
  }
  if (node.kind === "split") {
    for (const child of node.children) collectSessionIds(child, out);
  }
}

export function collectLiveSessionIds(appState: AppStateSnapshot): Set<string> {
  const live = new Set<string>();
  for (const ws of appState.workspaces) {
    for (const surface of ws.surfaces) {
      const ids: string[] = [];
      collectSessionIds(surface.root, ids);
      for (const id of ids) live.add(id);
    }
  }
  return live;
}

export function sameSessionSet(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

export function useTerminalCwdPoll(): void {
  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    let prunedFrom: AppStateSnapshot | null = null;
    let prunedIds: ReadonlySet<string> = new Set<string>();

    const tick = async () => {
      if (inFlight || document.hidden) return;

      const { appState } = useAppStore.getState();
      if (!appState) return;

      const workspace = appState.workspaces.find(
        (w) => w.workspace_id === selectActiveWorkspaceId(useAppStore.getState()),
      );
      if (!workspace) return;

      const visibleIds: string[] = [];
      for (const surface of workspace.surfaces) {
        collectSessionIds(surface.root, visibleIds);
      }

      const cwdStore = useTerminalCwdStore.getState();
      const osc7 = cwdStore.osc7SessionIds();
      const needed = visibleIds.filter((id) => !osc7.has(id));

      if (appState !== prunedFrom) {
        prunedFrom = appState;
        const live = collectLiveSessionIds(appState);
        if (!sameSessionSet(live, prunedIds)) {
          prunedIds = live;
          cwdStore.pruneCwds(live);
        }
      }

      if (needed.length === 0) return;

      inFlight = true;
      try {
        const result = await terminalSessionCwds(needed);
        if (!cancelled) {
          useTerminalCwdStore.getState().setPolledCwds(result);
        }
      } catch (err) {
        console.debug("terminal cwd poll failed:", err);
      } finally {
        inFlight = false;
      }
    };

    void tick();
    const timer = window.setInterval(() => void tick(), POLL_INTERVAL_MS);

    const onVisibility = () => {
      if (!document.hidden) void tick();
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
}
