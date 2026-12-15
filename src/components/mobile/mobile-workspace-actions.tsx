import { useState } from "react";
import type { WorkspaceSnapshot } from "@/tauri/types";
import {
  archiveWorkspace,
  closeWorkspace,
  setWorkspaceMuted,
  setWorkspacePinned,
  unarchiveWorkspace,
} from "@/tauri/commands";
import { useUIStore } from "@/stores/ui-store";
import { toast } from "@/lib/toast";
import { Archive, Bell, BellOff, Pencil, Pin, PinOff, X } from "lucide-react";

export function MobileWorkspaceActions({
  workspace,
  onDone,
}: {
  workspace: WorkspaceSnapshot;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const attached = workspace.attach_only || workspace.host_id != null;
  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
      onDone();
    } catch (error) {
      toast.error("Could not update workspace", { description: String(error) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mobile-workspace-actions">
      <p className="px-2 text-label text-muted-foreground truncate">
        {workspace.title}
      </p>
      <button
        disabled={busy}
        onClick={() => {
          onDone();
          useUIStore.getState().requestRenameWorkspace(workspace.workspace_id);
        }}
      >
        <Pencil size={18} aria-hidden />
        Rename workspace
      </button>
      <button
        disabled={busy}
        onClick={() =>
          void run(() =>
            setWorkspacePinned(workspace.workspace_id, !workspace.pinned_at),
          )
        }
      >
        {workspace.pinned_at ? (
          <PinOff size={18} aria-hidden />
        ) : (
          <Pin size={18} aria-hidden />
        )}
        {workspace.pinned_at ? "Unpin workspace" : "Pin workspace"}
      </button>
      <button
        disabled={busy}
        onClick={() =>
          void run(() =>
            setWorkspaceMuted(
              workspace.workspace_id,
              !workspace.notifications_muted,
            ),
          )
        }
      >
        {workspace.notifications_muted ? (
          <Bell size={18} aria-hidden />
        ) : (
          <BellOff size={18} aria-hidden />
        )}
        {workspace.notifications_muted
          ? "Unmute workspace"
          : "Mute workspace"}
      </button>
      <button
        disabled={busy}
        onClick={() =>
          void run(async () => {
            if (attached) await closeWorkspace(workspace.workspace_id, false);
            else {
              const id = await archiveWorkspace(workspace.workspace_id);
              toast.undoable({
                message: `Archived “${workspace.title}”`,
                description:
                  "Files stay on your desktop. Restore from Settings → Workspaces → Archive.",
                onUndo: async () => {
                  await unarchiveWorkspace(id);
                },
              });
            }
          })
        }
      >
        {attached ? <X size={18} aria-hidden /> : <Archive size={18} aria-hidden />}
        {attached ? "Close workspace" : "Archive workspace"}
      </button>
    </div>
  );
}
