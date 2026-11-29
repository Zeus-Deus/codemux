import { useEffect, useRef, useState } from "react";
import { getWorkspaceStatus } from "@/lib/pane-status";
import { useAppStore } from "@/stores/app-store";
import { useSidebarDensityStore } from "@/stores/sidebar-density-store";

/**
 * One polite live region for the state that matters most: an agent blocked
 * on the user. The sidebar shows "Needs you" in red, but that text is static
 * and a screen-reader user working elsewhere would never hear it.
 *
 * Announces once per transition into `permission`, per workspace. Workspaces
 * already blocked when the app loads are not announced, and a workspace that
 * stays blocked across snapshots is not announced again.
 *
 * It also stamps when each blocked workspace started waiting. A row stamps
 * its own status when it renders, but a blocker inside a folded project or
 * under the collapsed rail never mounts one, and the jump to the next
 * workspace that needs you orders by that stamp, longest-waiting first.
 * `observeStatus` is a no-op when the status is unchanged, so this never
 * resets a mounted row's stamp.
 */
export function NeedsYouAnnouncer() {
  const workspaces = useAppStore((s) => s.appState?.workspaces);
  const paneStatuses = useAppStore((s) => s.appState?.pane_statuses);
  const blockedRef = useRef<Set<string> | null>(null);
  const [message, setMessage] = useState({ text: "", seq: 0 });
  const observeStatus = useSidebarDensityStore((s) => s.observeStatus);

  useEffect(() => {
    if (!workspaces || !paneStatuses) return;
    const blocked = new Set<string>();
    const newlyBlocked: string[] = [];
    for (const ws of workspaces) {
      if (getWorkspaceStatus(ws.surfaces, paneStatuses) !== "permission") continue;
      blocked.add(ws.workspace_id);
      observeStatus(ws.workspace_id, "permission");
      if (blockedRef.current && !blockedRef.current.has(ws.workspace_id)) {
        newlyBlocked.push(`${ws.title} needs you`);
      }
    }
    blockedRef.current = blocked;
    if (newlyBlocked.length > 0) {
      setMessage((prev) => ({ text: newlyBlocked.join(". "), seq: prev.seq + 1 }));
    }
  }, [workspaces, paneStatuses, observeStatus]);

  return (
    <div role="status" aria-live="polite" className="sr-only">
      {/* Keyed so a repeat of the same sentence is still a new node to
          announce, not an unchanged text node the reader skips. */}
      {message.text && <span key={message.seq}>{message.text}</span>}
    </div>
  );
}
