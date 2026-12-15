import { useState } from "react";
import {
  ContextMenu,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  WorkspaceContextMenuItems,
  DeleteWorktreeDialog,
  archiveWorkspaceWithUndo,
} from "./sidebar-workspace-row";
import { ConfirmPushDialog } from "@/components/overlays/confirm-push-dialog";
import { ProjectImageDialog } from "@/components/overlays/project-image-dialog";
import { ProjectAppearanceMenu } from "./project-appearance-menu";
import { PluginThreadMenuItems } from "@/components/plugins/PluginActionMenus";
import { useProjectAppearance } from "./use-project-appearance";
import { WorkspaceMenuOpenContext } from "./workspace-menu-open-context";
import { useProjectAppearanceStore } from "@/stores/project-appearance-store";
import {
  closeWorkspace,
  closeWorkspaceWithWorktree,
  workspacePullBack,
  workspacePushToHost,
  type HostView,
} from "@/tauri/commands";
import { toast } from "@/lib/toast";
import type { WorkspaceSnapshot } from "@/tauri/types";
import type {
  SettleMenuAction,
  SnoozeMenuAction,
} from "./sidebar-workspace-row";

interface Props {
  workspace: WorkspaceSnapshot;
  repo: { name: string; path: string };
  settleAction?: SettleMenuAction;
  snoozeAction?: SnoozeMenuAction;
  unreadAction?: { onMarkUnread: () => void };
  children: React.ReactNode;
}

function WorkspaceProjectImageDialog({
  repo,
  onOpenChange,
}: {
  repo: { name: string; path: string };
  onOpenChange: (open: boolean) => void;
}) {
  const { imageUrl } = useProjectAppearance(repo.path);
  const setProjectImage = useProjectAppearanceStore((state) => state.setImage);
  return (
    <ProjectImageDialog
      open
      onOpenChange={onOpenChange}
      projectName={repo.name}
      initialValue={imageUrl}
      onSave={(value) => setProjectImage(repo.path, value)}
    />
  );
}

export function WorkspaceInboxMenu({
  workspace,
  repo,
  settleAction,
  snoozeAction,
  unreadAction,
  children,
}: Props) {
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [pendingPushHost, setPendingPushHost] = useState<HostView | null>(null);
  const [showImageDialog, setShowImageDialog] = useState(false);

  const isAttachOrRemote =
    workspace.attach_only === true || workspace.host_id != null;
  const isPrimary = !workspace.worktree_path;
  const canDelete =
    !isPrimary && workspace.protected !== true && !isAttachOrRemote;

  const handleArchiveOrClose = async () => {
    if (!isAttachOrRemote) return archiveWorkspaceWithUndo(workspace);

    try {
      if (workspace.worktree_path) {
        await closeWorkspaceWithWorktree(
          workspace.workspace_id,
          false,
          false,
          false,
        );
      } else {
        await closeWorkspace(workspace.workspace_id, false);
      }
      toast.success(
        `Closed "${workspace.title}" — it stays available on its host under Devices`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error("Close failed", {
        description: message,
      });
    }
  };

  const performPushToHost = async (host: HostView) => {
    try {
      const result = await workspacePushToHost(workspace.workspace_id, host.id);
      if (result.ok) {
        toast.undoable({
          message: result.message,
          description: "Tap Undo within 10s to pull it back.",
          onUndo: async () => {
            const undoResult = await workspacePullBack(workspace.workspace_id);
            if (undoResult.ok) {
              toast.success(`Pulled back from ${host.name}`);
            } else {
              toast.error("Pull back failed", {
                description: undoResult.message,
              });
            }
          },
        });
      } else {
        toast.error(`Push to ${host.name} failed`, {
          description: result.message,
        });
      }
    } catch (err) {
      toast.error("Push failed", {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return (
    <>
      <WorkspaceMenuOpenContext.Provider value={contextMenuOpen}>
        <ContextMenu onOpenChange={setContextMenuOpen}>
          <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
          {contextMenuOpen && (
            <WorkspaceContextMenuItems
              workspace={workspace}
              project={repo}
              settleAction={settleAction}
              snoozeAction={snoozeAction}
              unreadAction={unreadAction}
              projectMenu={
                <ProjectAppearanceMenu
                  projectName={repo.name}
                  projectPath={repo.path}
                  onRequestImageDialog={() => setShowImageDialog(true)}
                />
              }
              pluginMenu={<PluginThreadMenuItems workspace={workspace} />}
              onArchiveRequest={() => void handleArchiveOrClose()}
              onDeleteRequest={() => setShowDeleteDialog(true)}
              onRequestPushConfirm={(host) => setPendingPushHost(host)}
            />
          )}
        </ContextMenu>
      </WorkspaceMenuOpenContext.Provider>

      {showImageDialog && (
        <WorkspaceProjectImageDialog
          repo={repo}
          onOpenChange={setShowImageDialog}
        />
      )}
      {canDelete && showDeleteDialog && (
        <DeleteWorktreeDialog
          workspace={workspace}
          open
          onOpenChange={setShowDeleteDialog}
        />
      )}
      {pendingPushHost && (
        <ConfirmPushDialog
          open
          workspaceTitle={workspace.title}
          host={pendingPushHost}
          onConfirm={() => void performPushToHost(pendingPushHost)}
          onOpenChange={(open) => {
            if (!open) setPendingPushHost(null);
          }}
        />
      )}
    </>
  );
}
