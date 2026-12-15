import { useEffect, useRef, useState } from "react";
import { getWorkspaceStatus } from "@/lib/pane-status";
import { useAppStore } from "@/stores/app-store";
import { useSidebarDensityStore } from "@/stores/sidebar-density-store";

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
    const marks = useSidebarDensityStore.getState().statusSince;
    for (const ws of workspaces) {
      const status = getWorkspaceStatus(ws.surfaces, paneStatuses);
      if (status !== "permission") {
        if (marks[ws.workspace_id]?.status === "permission") {
          observeStatus(ws.workspace_id, status);
        }
        continue;
      }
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
      {message.text && <span key={message.seq}>{message.text}</span>}
    </div>
  );
}
