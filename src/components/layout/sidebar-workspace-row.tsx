import { Checkbox } from "@/components/ui/checkbox";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { useSidebarInboxStore } from "@/stores/sidebar-inbox-store";
import { AgentQuestionBadge } from "./agent-question-badge";
import { useEffect, useState } from "react";
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuSubContent,
} from "@/components/ui/context-menu";
import { groupEditors } from "@/lib/editor-groups";
import { useDelayedPending } from "@/hooks/use-delayed-pending";
import { useElapsedSeconds } from "@/hooks/use-elapsed-seconds";
import { EditorIcon } from "@/components/icons/editor-icon";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  AlarmClock,
  AlarmClockOff,
  Archive,
  Check,
  CircleDotDashed,
  Clock,
  Copy,
  Laptop,
  GitBranch,
  AlertTriangle,
  BellOff,
  Cloud,
  Mail,
  MonitorSmartphone,
  Pencil,
  Pin,
  PinOff,
  RotateCcw,
  Server,
  Terminal,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import {
  MENU_ROW,
  MENU_ROW_DESTRUCTIVE,
  MENU_ROW_META,
  MENU_ROW_TWO_LINE_COMPACT,
  MENU_SECTION_LABEL,
  MENU_SEPARATOR,
  MenuKeycap,
} from "@/components/ui/menu-chrome";
import { useProjectAppearance } from "./use-project-appearance";
import { openExternalUrl } from "@/lib/open-url";
import { PrStatusIcon, humanizePrState } from "@/components/github/pr-status-icon";
import {
  archiveWorkspace,
  archiveWorkspaceWithoutTeardown,
  checkoutDefaultBranchInWorkspace,
  closeWorkspace,
  closeWorkspaceWithWorktree,
  unarchiveWorkspace,
  setWorkspaceMuted,
  openInEditor,
  runWorkspaceSetup,
  workspacePullBack,
  workspacePushToHost,
  workspacesReconcileCopy,
  type HostView,
} from "@/tauri/commands";
import { useHosts } from "@/stores/hosts-store";
import {
  ConfirmPushDialog,
  shouldSkipPushConfirm,
} from "@/components/overlays/confirm-push-dialog";
import type { WorkspaceSnapshot, ActivePaneStatus } from "@/tauri/types";
import {
  providerForWorkspace,
  providerRef,
  providerRefLabel,
} from "@/lib/source-control";
import { selectActiveWorkspaceId, useAppStore, useHomeDir } from "@/stores/app-store";
import { isChatWorkspace } from "./sidebar-projects-model";
import {
  useTunnelStatusStore,
  tunnelStatusKind,
} from "@/stores/tunnel-status-store";
import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";
import { getWorkspaceStatus } from "@/lib/pane-status";
import {
  useSidebarDensityStore,
  formatElapsed,
  permissionBlockerText,
  isReviewExpanded,
  isRetiredPr,
  SETTLED_FADE_MS,
} from "@/stores/sidebar-density-store";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card";
import { useCoarseClock } from "@/lib/use-coarse-clock";
import { StatusIndicator } from "@/components/ui/status-indicator";
import { ProjectAvatar } from "@/components/ui/project-avatar";
import { ProjectTag } from "@/components/ui/project-tag";
import { IssueDetailPopover } from "@/components/github/issue-detail-popover";
import { toast } from "@/lib/toast";
import { useForceDelete } from "@/hooks/use-force-delete";
import { useDefaultBranch } from "./default-branch-cache";
import { useDetectedEditors } from "@/stores/editor-discovery-store";
import { computeSnoozePresets } from "./sidebar-snooze";
import { getTimeFormat } from "@/stores/settings-store";
import { useUIStore } from "@/stores/ui-store";
import { Eyebrow } from "@/components/ui/eyebrow";
import { PluginThreadMenuItems } from "@/components/plugins/PluginActionMenus";
import { Spinner } from "@/components/ui/spinner";

function isAttachOrRemoteWorkspace(workspace: WorkspaceSnapshot): boolean {
  return workspace.attach_only === true || workspace.host_id != null;
}

interface Props {
  workspace: WorkspaceSnapshot;
  isActive: boolean;
  projectChip?: { name: string; color: string | null };
}

/** Destructive delete confirmation for deletable worktrees. Archiving
 *  replaced the old hide/close paths, so this dialog only ever opens for
 *  a worktree the user explicitly asked to delete (shift-click on the
 *  archive button, or the context menu's "Delete worktree…").
 *
 *  Escalation state machine (shared `useForceDelete` hook): the first
 *  Delete issues `closeWorkspaceWithWorktree(..., forceDelete: false)`.
 *  If the backend rejects with a dirty-worktree message matching
 *  `USE_FORCE_PATTERN`, the dialog stays open, shows that message
 *  verbatim in the warning box, and the button flips to "Force delete",
 *  which reissues the same call with `forceDelete: true`. Any other
 *  rejection surfaces as an error toast and closes the dialog.
 *
 *  On a paired browser or phone the branch is always kept and there is
 *  no force step: the web-remote guard refuses both, so the dialog does
 *  not offer them (the dirty refusal becomes an error toast). */
const WORKSPACE_ROW_ATTRS = ["data-inbox-card", "data-settled-row", "data-snoozed-row", "data-ws-id"];

function workspaceRowElement(workspaceId: string): HTMLElement | null {
  const id = CSS.escape(workspaceId);
  return document.querySelector<HTMLElement>(
    WORKSPACE_ROW_ATTRS.map((attr) => `[${attr}="${id}"]`).join(","),
  );
}

function neighbourWorkspaceId(workspaceId: string): string | null {
  const rows = [
    ...document.querySelectorAll<HTMLElement>(WORKSPACE_ROW_ATTRS.map((attr) => `[${attr}]`).join(",")),
  ].filter((row) => row.getClientRects().length > 0);
  const ids = rows.map((row) => WORKSPACE_ROW_ATTRS.map((attr) => row.getAttribute(attr)).find(Boolean) ?? "");
  const index = ids.indexOf(workspaceId);
  if (index < 0) return null;
  return ids[index + 1] || ids[index - 1] || null;
}

function focusWorkspaceRow(
  workspaceId: string,
  { leaving = null, holdThroughToasts = false }: { leaving?: string | null; holdThroughToasts?: boolean } = {},
) {
  let held = 0;
  const step = (left: number) => {
    const retry = () => {
      if (left > 0) requestAnimationFrame(() => step(left - 1));
    };
    const row = workspaceRowElement(workspaceId);
    const focused = document.activeElement;
    if (row && focused === row) {
      const toasts = holdThroughToasts && document.querySelector("[data-sonner-toast]") !== null;
      if (++held < 4 || toasts) retry();
      return;
    }
    const free =
      !focused ||
      focused === document.body ||
      !!focused.closest("[data-sonner-toast]") ||
      WORKSPACE_ROW_ATTRS.some((attr) => focused.hasAttribute(attr)) ||
      (leaving !== null && !!workspaceRowElement(leaving)?.contains(focused));
    if (!free) return focused.closest('[role="menu"]') ? retry() : undefined;
    row?.focus();
    retry();
  };
  requestAnimationFrame(() => step(60));
}

async function archiveAndOfferUndo(
  workspace: WorkspaceSnapshot,
  archive: (workspaceId: string) => Promise<string>,
): Promise<void> {
  const workspaceId = workspace.workspace_id;
  const wasActive = selectActiveWorkspaceId(useAppStore.getState()) === workspaceId;
  const neighbour = neighbourWorkspaceId(workspaceId);
  const archiveId = await archive(workspaceId);
  if (neighbour) focusWorkspaceRow(neighbour, { leaving: workspaceId });
  toast.undoable({
    message: `Archived "${workspace.title}"`,
    description: "Restore anytime from Settings → Workspaces → Archive.",
    onUndo: async () => {
      const restoredId = await unarchiveWorkspace(archiveId, { select: wasActive });
      focusWorkspaceRow(restoredId, { holdThroughToasts: true });
    },
  });
}

export async function archiveWorkspaceWithUndo(workspace: WorkspaceSnapshot): Promise<void> {
  try {
    await archiveAndOfferUndo(workspace, archiveWorkspace);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (
      !isRemoteClient() &&
      workspace.worktree_path &&
      !isAttachOrRemoteWorkspace(workspace) &&
      message.startsWith("The workspace is still open because teardown could not be verified.")
    ) {
      toast.error("Archive failed", {
        id: `archive-teardown-${workspace.workspace_id}`,
        className: "cn-toast-archive-recovery",
        description: message,
        duration: Infinity,
        action: {
          label: "Archive without running teardown",
          onClick: async () => {
            try {
              await archiveAndOfferUndo(workspace, archiveWorkspaceWithoutTeardown);
            } catch (err) {
              toast.error("Archive failed", {
                description: err instanceof Error ? err.message : String(err),
              });
            }
          },
        },
      });
    } else {
      toast.error("Archive failed", { description: message });
    }
  }
}

export function DeleteWorktreeDialog({
  workspace,
  open,
  onOpenChange,
}: {
  workspace: WorkspaceSnapshot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const remote = isRemoteClient();
  const [deleteBranch, setDeleteBranch] = useState(() => !remote);

  const hasUnpushed = workspace.git_ahead > 0;
  const hasUncommitted = workspace.git_changed_files > 0;
  const hasWarnings = hasUnpushed || hasUncommitted;

  const warningMessage = hasUnpushed && hasUncommitted
    ? "Has uncommitted changes and unpushed commits"
    : hasUncommitted
      ? "Has uncommitted changes"
      : hasUnpushed
        ? "Has unpushed commits"
        : null;

  const { forceMessage, confirm, reset } = useForceDelete({
    run: (force) =>
      closeWorkspaceWithWorktree(
        workspace.workspace_id,
        true,
        deleteBranch,
        force,
      ),
    onDone: () => handleOpenChange(false),
    onError: (message) => {
      toast.error("Delete failed", { description: message });
      handleOpenChange(false);
    },
  });

  function handleOpenChange(next: boolean) {
    if (!next) {
      // Reset per-open state so a re-open starts un-escalated.
      reset();
      setDeleteBranch(!remote);
    }
    onOpenChange(next);
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent showCloseButton={false} className="max-w-[340px]">
        <DialogHeader>
          <DialogTitle className="text-body">
            Delete worktree &ldquo;{workspace.title}&rdquo;?
          </DialogTitle>
          <DialogDescription>
            {remote
              ? "Permanently removes the worktree directory from disk. The branch is kept."
              : "Permanently removes the worktree directory from disk. To keep the files, archive the workspace instead."}
          </DialogDescription>
        </DialogHeader>

        {(forceMessage !== null || hasWarnings) && (
          <div className="flex items-center gap-2 rounded-md bg-bad-soft px-2.5 py-1.5 text-label text-bad">
            <AlertTriangle className="size-3.5 shrink-0" />
            {forceMessage ?? warningMessage}
          </div>
        )}

        {!remote && (
          <label className="flex items-center gap-2 cursor-pointer select-none">
            <Checkbox
              checked={deleteBranch}
              onCheckedChange={(checked) => setDeleteBranch(checked === true)}
            />
            <span className="text-label text-muted-foreground">
              Also delete local branch
            </span>
          </label>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => handleOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            size="sm"
            onClick={() => void confirm()}
          >
            {forceMessage !== null ? "Force delete" : "Delete"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface SettleMenuAction {
  kind: "settle" | "unsettle";
  onAction: () => void;
}

export interface SnoozeMenuAction {
  kind: "snooze" | "wake";
  offered: boolean;
  onSnooze: (until: number) => void;
  onWake: () => void;
}

/** The "Snooze until…" submenu.
 *
 *  Its own component purely so the wake times are resolved at the right moment:
 *  Radix does not render a context menu's content until the menu opens, so this
 *  mounts on open and `useState`'s initialiser runs exactly once, right then.
 *  Resolving them where the *row* renders — which is what passing a preset
 *  array down did — meant "In 1 hour" could be up to a full coarse tick (~30s)
 *  in the past by the time it was clicked, and it made every row in the sidebar
 *  re-render on every tick to keep a menu current that nobody had opened. */
function SnoozeUntilSubmenu({
  onSnooze,
}: {
  onSnooze: (until: number) => void;
}) {
  const [presets] = useState(() => computeSnoozePresets(Date.now(), getTimeFormat()));
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger className={MENU_ROW}>
        <AlarmClock />
        <span className="flex-1">Snooze until…</span>
      </ContextMenuSubTrigger>
      <ContextMenuSubContent {...SUBMENU_CASCADE} className="w-[246px]">
        {presets.map((preset) => (
          <ContextMenuItem
            key={preset.id}
            className={MENU_ROW}
            onClick={() => onSnooze(preset.at)}
          >
            <Clock />
            <span className="flex-1">{preset.label}</span>
            <span className={cn(MENU_ROW_META, "tabular-nums")}>
              {preset.whenLabel}
            </span>
          </ContextMenuItem>
        ))}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}

const SUBMENU_CASCADE = { sideOffset: -4, alignOffset: -6 } as const;

export interface MenuProject {
  name: string;
  path: string;
}

function MenuProjectAvatar({ project }: { project: MenuProject }) {
  const appearance = useProjectAppearance(project.path);
  return <ProjectTag name={project.name} color={appearance.customColor} />;
}

function WorkspaceMenuHeader({
  workspace,
  project,
}: {
  workspace: WorkspaceSnapshot;
  project: MenuProject | null;
}) {
  const additions = workspace.git_additions ?? 0;
  const deletions = workspace.git_deletions ?? 0;
  const hasStats = additions > 0 || deletions > 0;

  return (
    <div className="flex items-center gap-2.5 px-2 pt-1.5 pb-2">
      {project ? (
        <MenuProjectAvatar project={project} />
      ) : (
        <ProjectTag name={workspace.title} />
      )}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-body-sm font-semibold text-foreground">
          {workspace.title}
        </span>
        {project && (
          <span className="truncate text-label text-subtle-foreground">
            {project.name}
          </span>
        )}
      </span>
      {hasStats && (
        <span className="flex shrink-0 gap-1.5 font-mono text-caption tabular-nums">
          {additions > 0 && (
            <span className="text-ok">+{additions}</span>
          )}
          {deletions > 0 && (
            <span className="text-bad">−{deletions}</span>
          )}
        </span>
      )}
    </div>
  );
}

function MoveToDeviceSubmenu({
  hosts,
  onPick,
}: {
  hosts: HostView[];
  onPick: (host: HostView) => void;
}) {
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger className={MENU_ROW}>
        <MonitorSmartphone />
        <span className="flex-1">Move to device…</span>
      </ContextMenuSubTrigger>
      <ContextMenuSubContent {...SUBMENU_CASCADE} className="w-[246px]">
        <div
          className={cn(
            MENU_ROW_TWO_LINE_COMPACT,
            "flex items-center text-foreground",
          )}
        >
          <MonitorSmartphone className="size-3.5 shrink-0 text-subtle-foreground" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate">This device</span>
          </span>
          <Check className="size-3.5 shrink-0 text-muted-foreground" />
        </div>
        {hosts.length === 0 ? (
          <p className="px-[9px] pt-2 pb-1.5 text-label leading-snug text-subtle-foreground">
            No other devices signed in.
          </p>
        ) : (
          hosts.map((host) => (
            <ContextMenuItem
              key={host.id}
              className={MENU_ROW_TWO_LINE_COMPACT}
              onClick={() => onPick(host)}
            >
              <Server />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{host.name}</span>
                <span className={cn("truncate text-caption text-subtle-foreground", !host.dirty && "font-mono")}>
                  {host.dirty ? "not synced yet" : host.ssh_target}
                </span>
              </span>
            </ContextMenuItem>
          ))
        )}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}

export function WorkspaceContextMenuItems({
  workspace,
  project,
  settleAction,
  snoozeAction,
  unreadAction,
  projectMenu,
  pluginMenu,
  onArchiveRequest,
  onDeleteRequest,
  onRequestPushConfirm,
}: {
  workspace: WorkspaceSnapshot;
  project?: MenuProject;
  settleAction?: SettleMenuAction;
  snoozeAction?: SnoozeMenuAction;
  unreadAction?: { onMarkUnread: () => void };
  projectMenu?: React.ReactNode;
  pluginMenu?: React.ReactNode;
  onArchiveRequest: () => void;
  onDeleteRequest: () => void;
  onRequestPushConfirm?: (host: HostView) => void;
}) {
  const requestRenameWorkspace = useUIStore(
    (state) => state.requestRenameWorkspace,
  );
  const isActiveWorkspace = useAppStore(
    (s) => selectActiveWorkspaceId(s) === workspace.workspace_id,
  );
  const editors = useDetectedEditors();
  const snooze = snoozeAction;
  const isWorktree = !!workspace.worktree_path;
  const isAttachOrRemote = isAttachOrRemoteWorkspace(workspace);
  const canDelete =
    isWorktree && workspace.protected !== true && !isAttachOrRemote;
  const defaultBranch = useDefaultBranch(
    workspace.project_root ?? (isWorktree ? null : workspace.cwd),
  );
  const homeDir = useHomeDir();

  const hosts = useHosts();

  const isRemote =
    workspace.host_id !== null && workspace.host_id !== undefined;
  const setPushPullInFlight = useAppStore(
    (s) => s.setWorkspacePushPullInFlight,
  );
  const setTransferError = useAppStore((s) => s.setWorkspacePushPullError);

  const handleMoveToHost = async (host: HostView) => {
    setPushPullInFlight(workspace.workspace_id);
    try {
      const result = await workspacePushToHost(
        workspace.workspace_id,
        host.id,
      );
      if (result.ok) {
        toast.undoable({
          message: result.message,
          description: "Tap Undo within 10s to pull it back.",
          onUndo: async () => {
            const undoResult = await workspacePullBack(
              workspace.workspace_id,
            );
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
        setTransferError(`Push to ${host.name} failed: ${workspace.title}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error("Push failed", { description: message });
      setTransferError(`Push to ${host.name} failed: ${workspace.title}`);
    } finally {
      setPushPullInFlight(null);
    }
  };

  const handleReconcileCopy = async () => {
    try {
      const message = await workspacesReconcileCopy(workspace.workspace_id);
      toast.success("Copy reconciled", { description: message });
    } catch (err) {
      toast.error("Couldn't reconcile copy", {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handlePullBack = async () => {
    setPushPullInFlight(workspace.workspace_id);
    const sourceHostId = workspace.host_id;
    const sourceHost = sourceHostId
      ? hosts.find((h) => h.id === sourceHostId)
      : null;
    try {
      const result = await workspacePullBack(workspace.workspace_id);
      if (result.ok) {
        if (sourceHost) {
          toast.undoable({
            message: "Pulled back to this device",
            description: `From ${sourceHost.name}. Tap Undo within 10s to send it back.`,
            onUndo: async () => {
              const undoResult = await workspacePushToHost(
                workspace.workspace_id,
                sourceHost.id,
              );
              if (undoResult.ok) {
                toast.success(undoResult.message);
              } else {
                toast.error("Push back failed", {
                  description: undoResult.message,
                });
              }
            },
          });
        } else {
          toast.success("Pulled back to this device", {
            description: result.message,
          });
        }
      } else {
        toast.error("Pull back failed", {
          description: result.message,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error("Pull back failed", { description: message });
    } finally {
      setPushPullInFlight(null);
    }
  };

  const handleCopyBranch = () => {
    if (workspace.git_branch) {
      navigator.clipboard.writeText(workspace.git_branch).catch(console.error);
    }
  };

  const handleToggleMute = () => {
    setWorkspaceMuted(
      workspace.workspace_id,
      !workspace.notifications_muted,
    ).catch(console.error);
  };

  const handleTogglePinned = async () => {
    const pinned = workspace.pinned_at != null;
    try {
      await useSidebarInboxStore.getState().setPinned(workspace.workspace_id, !pinned);
    } catch (err) {
      toast.error(pinned ? "Unpin failed" : "Pin failed", {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleOpenInEditor = (editorId: string) => {
    openInEditor(editorId, workspace.cwd).catch(console.error);
  };

  const handleCheckoutDefault = async () => {
    try {
      const branch = await checkoutDefaultBranchInWorkspace(workspace.workspace_id);
      toast.success(`Switched to ${branch}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error(`Couldn't switch: ${message}`);
    }
  };

  const isChat = isChatWorkspace(workspace, homeDir);
  const hasRepo = !isChat && workspace.is_git !== false;
  const showCheckoutDefault = !isWorktree && hasRepo;
  const isOnDefault =
    defaultBranch !== null && workspace.git_branch === defaultBranch;

  return (
    <ContextMenuContent className="w-[274px]">
      <WorkspaceMenuHeader workspace={workspace} project={project ?? null} />
      <ContextMenuLabel className={MENU_SECTION_LABEL}>
        Workspace
      </ContextMenuLabel>
      <ContextMenuItem
        className={MENU_ROW}
        onClick={() => void handleTogglePinned()}
      >
        {workspace.pinned_at != null ? <PinOff /> : <Pin />}
        <span className="flex-1">
          {workspace.pinned_at != null ? "Unpin workspace" : "Pin workspace"}
        </span>
      </ContextMenuItem>
      {workspace.pinned_at == null && (
        <>
          {settleAction?.kind === "unsettle" && (
            <ContextMenuItem className={MENU_ROW} onClick={settleAction.onAction}>
              <Undo2 />
              <span className="flex-1">Un-settle workspace</span>
            </ContextMenuItem>
          )}
          {snooze?.kind === "wake" && (
            <ContextMenuItem className={MENU_ROW} onClick={snooze.onWake}>
              <AlarmClockOff />
              <span className="flex-1">Wake now</span>
            </ContextMenuItem>
          )}
          {settleAction?.kind === "settle" && (
            <ContextMenuItem className={MENU_ROW} onClick={settleAction.onAction}>
              <Check />
              <span className="flex-1">Settle workspace</span>
            </ContextMenuItem>
          )}
          {snooze?.kind === "snooze" && snooze.offered && (
            <SnoozeUntilSubmenu onSnooze={snooze.onSnooze} />
          )}
        </>
      )}
      {unreadAction && (
        <ContextMenuItem className={MENU_ROW} onClick={unreadAction.onMarkUnread}>
          <Mail />
          <span className="flex-1">Mark unread</span>
        </ContextMenuItem>
      )}

      <ContextMenuLabel className={cn(MENU_SECTION_LABEL, "mt-1")}>
        Actions
      </ContextMenuLabel>
      <ContextMenuItem
        className={MENU_ROW}
        onClick={() => requestRenameWorkspace(workspace.workspace_id)}
      >
        <Pencil />
        <span className="flex-1">Rename workspace</span>
        {isActiveWorkspace && <MenuKeycap actionId="renameWorkspace" />}
      </ContextMenuItem>
      {editors.length === 1 ? (
        <ContextMenuItem
          className={MENU_ROW}
          onClick={() => handleOpenInEditor(editors[0].id)}
        >
          <EditorIcon id={editors[0].id} className="size-3.5 shrink-0" />
          <span className="flex-1">Open in {editors[0].name}</span>
        </ContextMenuItem>
      ) : editors.length > 1 ? (
        (() => {
          const groupedEditors = groupEditors(editors);
          const showGroupLabels = groupedEditors.length > 1;
          return (
            <ContextMenuSub>
              <ContextMenuSubTrigger className={MENU_ROW}>
                <Terminal />
                <span className="flex-1">Open in editor</span>
              </ContextMenuSubTrigger>
              <ContextMenuSubContent {...SUBMENU_CASCADE} className="w-[186px]">
                {groupedEditors.map((group, groupIdx) => (
                  <ContextMenuGroup key={group.id}>
                    {groupIdx > 0 && (
                      <ContextMenuSeparator className={MENU_SEPARATOR} />
                    )}
                    {showGroupLabels && (
                      <ContextMenuLabel className={MENU_SECTION_LABEL}>
                        {group.label}
                      </ContextMenuLabel>
                    )}
                    {group.editors.map((editor) => (
                      <ContextMenuItem
                        key={editor.id}
                        className={MENU_ROW}
                        onClick={() => handleOpenInEditor(editor.id)}
                      >
                        <EditorIcon id={editor.id} className="size-3.5 shrink-0" />
                        <span className="flex-1">{editor.name}</span>
                      </ContextMenuItem>
                    ))}
                  </ContextMenuGroup>
                ))}
              </ContextMenuSubContent>
            </ContextMenuSub>
          );
        })()
      ) : null}
      {workspace.git_branch && (
        <ContextMenuItem className={MENU_ROW} onClick={handleCopyBranch}>
          <Copy />
          <span className="flex-1">Copy branch name</span>
        </ContextMenuItem>
      )}
      {showCheckoutDefault && (
        <ContextMenuItem
          className={MENU_ROW}
          onClick={handleCheckoutDefault}
          disabled={isOnDefault}
        >
          <GitBranch />
          <span className="flex-1">Checkout default branch</span>
        </ContextMenuItem>
      )}
      {!isChat && (
        <ContextMenuItem
          className={MENU_ROW}
          onClick={() => runWorkspaceSetup(workspace.workspace_id).catch(console.error)}
        >
          <RotateCcw />
          <span className="flex-1">Re-run setup</span>
        </ContextMenuItem>
      )}
      <ContextMenuItem className={MENU_ROW} onClick={handleToggleMute}>
        <BellOff />
        <span className="flex-1">
          {workspace.notifications_muted
            ? "Unmute notifications"
            : "Mute notifications"}
        </span>
        <span
          aria-hidden
          data-mute-switch
          className={cn(
            "ml-auto flex h-4.5 w-7.5 shrink-0 items-center rounded-full p-0.5 transition-colors duration-150",
            workspace.notifications_muted
              ? "justify-end bg-foreground"
              : "bg-line-strong",
          )}
        >
          <span
            className={cn(
              "size-3.5 rounded-full",
              workspace.notifications_muted
                ? "bg-background"
                : "bg-subtle-foreground",
            )}
          />
        </span>
      </ContextMenuItem>

      <ContextMenuLabel className={cn(MENU_SECTION_LABEL, "mt-1")}>
        Organize
      </ContextMenuLabel>
      {projectMenu}
      {workspace.divergent_copy && (
        <ContextMenuItem
          className={MENU_ROW}
          onClick={() => void handleReconcileCopy()}
        >
          <GitBranch />
          <span className="flex-1">Reconcile copy…</span>
        </ContextMenuItem>
      )}
      {isRemote ? (
        <ContextMenuItem
          className={MENU_ROW}
          onClick={() => void handlePullBack()}
        >
          <MonitorSmartphone />
          <span className="flex-1">Pull back to this device</span>
        </ContextMenuItem>
      ) : (
        <MoveToDeviceSubmenu
          hosts={hosts}
          onPick={(host) => {
            if (onRequestPushConfirm && !shouldSkipPushConfirm(host.id)) {
              onRequestPushConfirm(host);
            } else {
              void handleMoveToHost(host);
            }
          }}
        />
      )}

      {pluginMenu}

      <div aria-hidden className="h-2" />
      <ContextMenuItem className={MENU_ROW} onClick={onArchiveRequest}>
        <Archive />
        <span className="flex-1 text-muted-foreground">
          {isAttachOrRemote ? "Close workspace" : "Archive workspace"}
        </span>
      </ContextMenuItem>
      {canDelete && (
        <ContextMenuItem
          className={MENU_ROW_DESTRUCTIVE}
          onClick={onDeleteRequest}
        >
          <Trash2 />
          <span className="flex-1">Delete worktree…</span>
        </ContextMenuItem>
      )}
    </ContextMenuContent>
  );
}

export function SidebarWorkspaceRow({ workspace, isActive, projectChip }: Props) {
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [pendingPushHost, setPendingPushHost] = useState<HostView | null>(
    null,
  );
  const setPushPullInFlight = useAppStore(
    (s) => s.setWorkspacePushPullInFlight,
  );

  const performPushToHost = async (host: HostView) => {
    setPushPullInFlight(workspace.workspace_id);
    try {
      const result = await workspacePushToHost(
        workspace.workspace_id,
        host.id,
      );
      if (result.ok) {
        toast.undoable({
          message: result.message,
          description: "Tap Undo within 10s to pull it back.",
          onUndo: async () => {
            const undoResult = await workspacePullBack(
              workspace.workspace_id,
            );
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
    } finally {
      setPushPullInFlight(null);
    }
  };

  const workspaceStatus: ActivePaneStatus | null = useAppStore((s) => {
    if (!s.appState) return null;
    return getWorkspaceStatus(workspace.surfaces, s.appState.pane_statuses);
  });

  const handleActivate = () => {
    activateWorkspaceInteraction(workspace.workspace_id).catch(console.error);
  };

  const handleArchive = () => archiveWorkspaceWithUndo(workspace);

  const handleClose = async () => {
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
      toast.error("Close failed", { description: message });
    }
  };

  const isPrimary = !workspace.worktree_path;
  const isRepoRoot = workspace.protected === true;
  const isAttachOrRemote = isAttachOrRemoteWorkspace(workspace);
  const canDelete = !isPrimary && !isRepoRoot && !isAttachOrRemote;
  const handleArchiveOrClose = isAttachOrRemote ? handleClose : handleArchive;
  const isRemote =
    workspace.host_id !== null && workspace.host_id !== undefined;
  const tunnelKind = tunnelStatusKind(
    useTunnelStatusStore((s) => s.byWorkspace[workspace.workspace_id]),
  );
  const isPushOrPullInFlight = useAppStore(
    (s) => s.workspacePushPullInFlight === workspace.workspace_id,
  );

  const isWorktreeRow =
    !isPushOrPullInFlight &&
    !isRemote &&
    !isPrimary;
  const shipped = useSidebarDensityStore(
    (s) => s.workHistory[workspace.workspace_id]?.shipped,
  );
  const prRetired = isRetiredPr(shipped, workspace.pr_number);
  const showWorkspaceIconAsPr =
    isWorktreeRow && !!workspace.pr_state && !prRetired;

  const inFlightStartedAt = useAppStore(
    (s) =>
      s.workspacePushPullInFlight === workspace.workspace_id
        ? s.workspacePushPullStartedAt
        : null,
  );
  const sidebarElapsedSec = useElapsedSeconds(inFlightStartedAt);
  const showPushPullSpinner = useDelayedPending(isPushOrPullInFlight);
  const icon = showPushPullSpinner ? (
    <Spinner immediate className="size-3.5 text-muted-foreground" role="presentation" aria-hidden />
  ) : isRemote ? (
    <Cloud className="size-3.5 shrink-0 text-muted-foreground" />
  ) : isPrimary ? (
    <Laptop className="size-3.5 shrink-0 text-muted-foreground" />
  ) : showWorkspaceIconAsPr ? (
    <PrStatusIcon state={workspace.pr_state} size={3.5} />
  ) : (
    <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
  );

  const prHumanState = humanizePrState(workspace.pr_state);
  const provider = providerForWorkspace(workspace);
  const handlePrClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (workspace.pr_url) void openExternalUrl(workspace.pr_url, { event: e });
  };

  const hasDiff = workspace.git_additions > 0 || workspace.git_deletions > 0;
  const hasAheadBehind = workspace.git_ahead > 0 || workspace.git_behind > 0;
  const isDirty = workspace.git_changed_files > 0 || hasDiff;

  const observeStatus = useSidebarDensityStore((s) => s.observeStatus);
  const observeWork = useSidebarDensityStore((s) => s.observeWork);
  const markSeen = useSidebarDensityStore((s) => s.markSeen);
  const settledAt = useSidebarDensityStore(
    (s) => s.settledAt[workspace.workspace_id],
  );
  const lastSeenAt = useSidebarDensityStore(
    (s) => s.lastSeenAt[workspace.workspace_id],
  );
  const statusMark = useSidebarDensityStore(
    (s) => s.statusSince[workspace.workspace_id],
  );

  useEffect(() => {
    observeStatus(workspace.workspace_id, workspaceStatus);
  }, [observeStatus, workspace.workspace_id, workspaceStatus]);

  useEffect(() => {
    observeWork(workspace.workspace_id, {
      issueNumber: workspace.linked_issue?.number ?? null,
      issueTitle: workspace.linked_issue?.title ?? null,
      prNumber: workspace.pr_number,
      prState: workspace.pr_state,
    });
  }, [
    observeWork,
    workspace.workspace_id,
    workspace.linked_issue,
    workspace.pr_number,
    workspace.pr_state,
  ]);

  useEffect(() => {
    if (isActive) markSeen(workspace.workspace_id);
  }, [isActive, settledAt, markSeen, workspace.workspace_id]);

  const isWorking = workspaceStatus === "working";
  const isPermission = workspaceStatus === "permission";
  const isReview = workspaceStatus === "review";

  const reviewFresh =
    settledAt != null && Date.now() - settledAt < SETTLED_FADE_MS;
  const reviewExpanded = isReview && isReviewExpanded(settledAt, lastSeenAt);

  const isCard = isWorking || isPermission || reviewExpanded;

  const needsClock = isWorking || isPermission || reviewFresh;
  const now = useCoarseClock(needsClock);

  const statusElapsed = formatElapsed(
    statusMark != null ? now - statusMark.at : 0,
  );

  const settledOpacity =
    settledAt != null ? 1 - (now - settledAt) / SETTLED_FADE_MS : 0;
  const showSettledCheck =
    !isWorking && !isPermission && settledOpacity > 0.05;

  const issueOnTitleLine = isWorking || reviewExpanded;

  const displayTitle =
    isCard && workspace.linked_issue
      ? workspace.linked_issue.title
      : workspace.title;
  const titleTooltip =
    isCard && workspace.linked_issue && workspace.git_branch
      ? workspace.git_branch
      : undefined;

  const shippedCount = shipped?.length ?? 0;
  const showTally = !isCard && shippedCount > 0;
  const showTitleMute =
    isCard && workspace.notifications_muted;

  const gitLineHasContent =
    !!workspace.git_branch ||
    hasAheadBehind ||
    hasDiff ||
    !!tunnelKind ||
    (!issueOnTitleLine &&
      (!!workspace.linked_issue || workspace.notifications_muted));
  const showGitLine = isWorking
    ? gitLineHasContent
    : !isCard &&
      (isDirty ||
        hasAheadBehind ||
        !!tunnelKind ||
        !!workspace.linked_issue ||
        workspace.notifications_muted);

  const prOpen = workspace.pr_state === "OPEN";

  return (
    <>
      <ContextMenu onOpenChange={setContextMenuOpen}>
        <ContextMenuTrigger asChild>
          <div
            role="button"
            tabIndex={0}
            onClick={handleActivate}
            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") handleActivate(); }}
            className={cn(
              "group/row mx-1.5 flex pl-[18px] pr-2 text-body cursor-pointer relative transition-colors duration-150",
              isCard
                ? "py-1.5 rounded-lg border"
                : "py-1 rounded-lg hover:bg-muted/40",
              isWorking && "border-border/60 bg-muted/30",
              isPermission && "border-status-attention/25 bg-status-attention/5",
              reviewExpanded && "border-status-open/20 bg-status-open/5",
              isActive && "bg-sidebar-accent",
            )}
          >
            <div className="relative size-5 flex items-center justify-center shrink-0 mr-2">
              {workspaceStatus === "working" ? (
                <CircleDotDashed
                  role="img"
                  aria-label="Agent working"
                  className="size-3.5 text-status-working"
                />
              ) : (
                <>
                  {showWorkspaceIconAsPr ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={handlePrClick}
                          onAuxClick={(e) => {
                            if (e.button === 1) handlePrClick(e);
                          }}
                          disabled={!workspace.pr_url}
                          aria-label={
                            workspace.pr_number
                              ? `Open ${providerRefLabel(provider, workspace.pr_number)} on ${provider.name} — ${prHumanState ?? provider.nounTitle}`
                              : `Open ${provider.noun} on ${provider.name} — ${prHumanState ?? ""}`
                          }
                          className={cn(
                            "inline-flex items-center justify-center rounded-sm transition-opacity duration-150",
                            workspace.pr_url ? "hover:opacity-70" : "cursor-not-allowed opacity-60",
                          )}
                        >
                          {icon}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        {prHumanState
                          ? `${prHumanState} ${provider.shortNoun}`
                          : provider.nounTitle}
                        {workspace.pr_number
                          ? ` ${providerRef(provider, workspace.pr_number)}`
                          : ""}
                        {workspace.pr_url ? " — click to open" : ""}
                      </TooltipContent>
                    </Tooltip>
                  ) : (
                    icon
                  )}
                  {workspaceStatus && (
                    <StatusIndicator
                      status={workspaceStatus}
                      className="absolute -top-0.5 -right-0.5"
                    />
                  )}
                </>
              )}
            </div>

            <AgentQuestionBadge workspaceId={workspace.workspace_id} />
            {projectChip && (
              <div className="flex size-5 items-center shrink-0 -ml-1 mr-1.5">
                <ProjectAvatar
                  name={projectChip.name}
                  color={projectChip.color}
                  size="sm"
                  shape="square"
                  className="font-bold"
                />
              </div>
            )}

            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-1.5">
                <span
                  title={titleTooltip}
                  className={cn(
                  "truncate leading-tight",
                  isCard
                    ? "text-body font-semibold text-foreground"
                    : cn(
                        "text-body",
                        isActive
                          ? "text-foreground font-medium"
                          : "text-foreground/85",
                      ),
                )}>
                  {displayTitle}
                </span>

                {issueOnTitleLine && workspace.linked_issue && (
                  <IssueDetailPopover
                    providerKind={workspace.provider_kind}
                    workspaceId={workspace.workspace_id}
                    issue={workspace.linked_issue}
                  />
                )}

                {showTitleMute && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <BellOff
                        className="size-3 shrink-0 text-subtle-foreground"
                        aria-label="Notifications muted"
                      />
                    </TooltipTrigger>
                    <TooltipContent side="bottom">
                      Agent notifications muted
                    </TooltipContent>
                  </Tooltip>
                )}

                {(showSettledCheck ||
                  showTally ||
                  sidebarElapsedSec !== null ||
                  workspace.notification_count > 0) && (
                  <span className="ml-auto flex items-center gap-1.5 shrink-0">
                    {/* Outside the shared hover-card group (`@/lib/hover-card-group`):
                        it is nested inside the row's own workspace card's trigger, so
                        joining the group would have it supersede — and force-close —
                        the very card it sits on top of. It can therefore still stack
                        over the workspace card, which the group invariant otherwise
                        rules out. */}
                    {showTally && (
                      <HoverCard openDelay={120} closeDelay={80}>
                        <HoverCardTrigger asChild>
                          <button
                            type="button"
                            onClick={(e) => e.stopPropagation()}
                            aria-label={`${shippedCount} shipped`}
                            className="flex items-center gap-1 text-label leading-none tabular-nums text-muted-foreground select-none transition-transform duration-150 group-hover/row:-translate-x-8"
                          >
                            <span className="text-status-open">✓</span>
                            {shippedCount} shipped
                          </button>
                        </HoverCardTrigger>
                        <HoverCardContent
                          side="right"
                          align="start"
                          className="w-64 p-2"
                        >
                          <Eyebrow className="mb-1.5">
                            Shipped from this workspace
                          </Eyebrow>
                          <ul className="space-y-1">
                            {shipped?.map((r) => (
                              <li
                                key={r.prNumber}
                                className="flex items-baseline gap-1.5 text-label"
                              >
                                <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                                  #{r.issueNumber ?? r.prNumber}
                                </span>
                                {r.title && (
                                  <span className="truncate text-foreground/80">
                                    {r.title}
                                  </span>
                                )}
                              </li>
                            ))}
                          </ul>
                        </HoverCardContent>
                      </HoverCard>
                    )}
                    {showSettledCheck && (
                      <span
                        className="text-status-open text-label leading-none tabular-nums select-none"
                        style={{ opacity: settledOpacity }}
                        aria-label="Recently finished"
                      >
                        ✓
                      </span>
                    )}
                    {sidebarElapsedSec !== null && (
                      <span
                        title="Push/pull in progress — large workspaces can take a while."
                        className="rounded-full bg-muted/60 px-1.5 py-0 text-caption font-medium tabular-nums leading-[14px] text-muted-foreground"
                      >
                        {sidebarElapsedSec}s
                      </span>
                    )}
                    {workspace.notification_count > 0 && (
                      <Badge
                        variant="outline"
                        className="text-caption tabular-nums text-warning bg-warning/15 border-transparent px-1.5 py-0 leading-[14px] h-[14px] transition-opacity duration-150 group-hover/row:opacity-0"
                      >
                        {workspace.notification_count}
                      </Badge>
                    )}
                  </span>
                )}
              </div>

              {isWorking && (
                <div className="truncate text-label text-muted-foreground leading-tight mt-0.5">
                  Working · {statusElapsed}
                </div>
              )}
              {isPermission && (
                <div className="truncate text-label text-status-attention leading-tight mt-0.5">
                  {permissionBlockerText(workspace)} · {statusElapsed}
                </div>
              )}
              {reviewExpanded && (
                <div className="truncate text-label leading-tight mt-0.5">
                  <span className="text-status-open font-medium">Done</span>
                  <span className="text-muted-foreground">
                    {prOpen
                      ? " · PR opened · review when ready"
                      : " · review when ready"}
                  </span>
                </div>
              )}

              {showGitLine && (
                <div className={cn(
                  "flex items-center gap-1.5 font-mono leading-tight text-subtle-foreground",
                  isWorking ? "text-caption mt-1" : "text-label mt-0.5",
                )}>
                  {workspace.git_branch && (
                    <span className="truncate min-w-0">{workspace.git_branch}</span>
                  )}

                  {tunnelKind === "reconnecting" && (
                    <span className="shrink-0 rounded-sm px-1 text-caption leading-[14px] text-warning bg-warning/15">
                      Reconnecting…
                    </span>
                  )}
                  {tunnelKind === "lost" && (
                    <span className="shrink-0 rounded-sm px-1 text-caption leading-[14px] text-danger bg-danger/15">
                      Connection lost — retrying
                    </span>
                  )}

                  {hasAheadBehind && (
                    <span className={cn(
                      "flex items-center gap-1 shrink-0 tabular-nums",
                      "transition-opacity duration-150 group-hover/row:opacity-0",
                    )}>
                      {workspace.git_behind > 0 && (
                        <span className="text-warning">↓{workspace.git_behind}</span>
                      )}
                      {workspace.git_ahead > 0 && (
                        <span className="text-success">↑{workspace.git_ahead}</span>
                      )}
                    </span>
                  )}

                  {hasDiff && (
                    <span className={cn(
                      "flex items-center gap-1 shrink-0 tabular-nums ml-auto",
                      "transition-opacity duration-150 group-hover/row:opacity-0",
                    )}>
                      {workspace.git_additions > 0 && (
                        <span className="text-success">+{workspace.git_additions}</span>
                      )}
                      {workspace.git_deletions > 0 && (
                        <span className="text-danger">−{workspace.git_deletions}</span>
                      )}
                    </span>
                  )}

                  {!issueOnTitleLine &&
                    (workspace.linked_issue || workspace.notifications_muted) && (
                    <div className={cn(
                      "flex items-center gap-1 shrink-0 rounded-md px-1",
                      !hasDiff && "ml-auto",
                      "transition-[transform,background-color,box-shadow] duration-150 group-hover/row:-translate-x-8 group-hover/row:bg-muted group-hover/row:shadow-sm",
                    )}>
                      {workspace.notifications_muted && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <BellOff
                              className="size-3 text-subtle-foreground"
                              aria-label="Notifications muted"
                            />
                          </TooltipTrigger>
                          <TooltipContent side="bottom">
                            Agent notifications muted
                          </TooltipContent>
                        </Tooltip>
                      )}
                      {workspace.linked_issue && (
                        <IssueDetailPopover
                          providerKind={workspace.provider_kind}
                          workspaceId={workspace.workspace_id}
                          issue={workspace.linked_issue}
                        />
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            <Button
              variant="ghost"
              size="icon-xs"
              className="absolute right-2 inset-y-0 my-auto opacity-0 group-hover/row:opacity-100 transition-opacity duration-150 bg-muted text-muted-foreground shadow-sm hover:text-foreground dark:hover:bg-muted"
              onClick={(e) => {
                e.stopPropagation();
                if (e.shiftKey && canDelete) {
                  setShowDeleteDialog(true);
                  return;
                }
                void handleArchiveOrClose();
              }}
              aria-label={
                isAttachOrRemote ? "Close workspace" : "Archive workspace"
              }
            >
              {isAttachOrRemote ? (
                <X className="size-3.5" />
              ) : (
                <Archive className="size-3.5" />
              )}
            </Button>
          </div>
        </ContextMenuTrigger>
        {contextMenuOpen && (
          <WorkspaceContextMenuItems
            workspace={workspace}
            pluginMenu={<PluginThreadMenuItems workspace={workspace} />}
            onArchiveRequest={() => void handleArchiveOrClose()}
            onDeleteRequest={() => setShowDeleteDialog(true)}
            onRequestPushConfirm={(host) => setPendingPushHost(host)}
          />
        )}
      </ContextMenu>
      {showDeleteDialog && (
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
