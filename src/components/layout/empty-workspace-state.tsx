import { KbdKeys } from "@/components/ui/kbd";
import { useShortcutLabel } from "@/components/ui/menu-chrome";
import { useCallback, useLayoutEffect } from "react";
import {
  Folder,
  Plus,
  Terminal,
  Globe,
  ExternalLink,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { selectActiveWorkspaceId, useAppStore } from "@/stores/app-store";
import { useUIStore } from "@/stores/ui-store";
import { useMobileNavigationStore } from "@/stores/mobile-navigation-store";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import {
  createTab,
  createBrowserPane,
  openInEditor,
  closeWorkspace,
  closeWorkspaceWithWorktree,
} from "@/tauri/commands";
import { ensureEditorsDetected } from "@/stores/editor-discovery-store";
import { toast } from "@/lib/toast";
import { runDeleteWithForceToast } from "@/hooks/use-force-delete";
import { markPaneReady } from "@/lib/perf/interaction-trace";

interface ActionRowProps {
  icon: React.ReactNode;
  label: string;
  /** The `keybind-registry` action that does the same thing, if any. */
  actionId?: string;
  onClick: () => void;
}

function ActionRow({ icon, label, actionId, onClick }: ActionRowProps) {
  const keys = useShortcutLabel(actionId);
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-8 w-full items-center gap-2.5 rounded-control px-2 text-left text-body-sm text-foreground transition-colors duration-100 hover:bg-sel"
    >
      <span className="flex shrink-0 text-muted-foreground">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {keys && <KbdKeys keys={keys} />}
    </button>
  );
}

export function EmptyWorkspaceState() {
  const mobile = useMobileLayout();
  // Select the workspace OBJECT, not the whole snapshot. Structural sharing
  // keeps an unchanged workspace's reference across commits, so this only
  // re-renders when the active workspace itself changes — subscribing to
  // `appState` re-rendered on every snapshot / delta commit.
  const ws = useAppStore((s) =>
    s.appState?.workspaces.find(
      (w) => w.workspace_id === selectActiveWorkspaceId(s),
    ) ?? null,
  );
  const setShowFileSearch = useUIStore((s) => s.setShowFileSearch);

  const workspaceId = ws?.workspace_id;

  // This is a real, immediately usable pane state: the action buttons are the
  // content. Stamp it separately from WorkspaceMain's shell mount so a switch
  // to a workspace with no surface still produces a complete trace.
  useLayoutEffect(() => {
    if (workspaceId) markPaneReady("empty", { target: workspaceId });
  }, [workspaceId]);

  const handleOpenTerminal = useCallback(() => {
    if (workspaceId) createTab(workspaceId, "terminal").catch(console.error);
  }, [workspaceId]);

  const handleOpenBrowser = useCallback(() => {
    if (!ws) return;
    const surface = ws.surfaces.find(
      (s) => s.surface_id === ws.active_surface_id,
    );
    if (surface) {
      createBrowserPane(surface.active_pane_id).catch(console.error);
    }
  }, [ws]);

  const handleOpenInEditor = useCallback(async () => {
    if (!ws) return;
    const editors = await ensureEditorsDetected();
    if (editors.length > 0) {
      openInEditor(editors[0].id, ws.cwd).catch(console.error);
    }
  }, [ws]);

  const handleSearchFiles = useCallback(() => {
    setShowFileSearch(true);
  }, [setShowFileSearch]);

  // A per-branch worktree can have its files removed; a repo root
  // (protected) or a non-worktree workspace (primary checkout, plain
  // folder, Home — `worktree_path` null) can only be closed. This mirrors
  // the sidebar row's delete gate so the two affordances stay in lockstep
  // with the backend's removal guard.
  const isWorktree = !!ws?.worktree_path;
  const isRepoRoot = ws?.protected === true;
  const canRemoveWorktree = isWorktree && !isRepoRoot;

  const handleDeleteWorkspace = useCallback(() => {
    if (!workspaceId) return;
    const title = ws?.title || "this workspace";
    const confirmed = window.confirm(
      canRemoveWorktree
        ? `Delete the worktree "${title}"? Files on disk will be removed.`
        : `Close "${title}"? Files on disk are left untouched.`,
    );
    if (!confirmed) return;
    if (canRemoveWorktree) {
      // Worktree removal: the first attempt goes out non-forced. A dirty
      // worktree now REFUSES before the workspace is closed; the helper
      // toasts that message and its "Force delete" action reissues with
      // forceDelete=true. Any other rejection is a plain error toast.
      void runDeleteWithForceToast({
        run: (force) =>
          closeWorkspaceWithWorktree(workspaceId, true, false, force),
      });
    } else {
      // No worktree of its own — a destructive close would be refused by
      // the backend guard and toast a misleading error. Close
      // (non-destructive) so the workspace disappears while its files
      // stay on disk.
      closeWorkspace(workspaceId, false).catch((err) =>
        toast.error("Close failed", {
          description: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }, [workspaceId, ws?.title, canRemoveWorktree]);

  if (mobile && workspaceId) {
    // There is no pane to split or native editor to open. Use the same
    // session picker as the title bar, including its in-flight guards.
    return (
      <div className="flex h-full flex-col overflow-y-auto px-6 pb-[var(--mobile-safe-bottom)]">
        <div className="mx-auto my-auto flex w-full max-w-xs flex-col gap-2 py-4">
          <p className="mb-2 text-center text-muted-foreground">No sessions open</p>
          <button
            type="button"
            className="mobile-primary"
            onClick={() => useMobileNavigationStore.getState().setSheet("sessions")}
          >
            <Plus size={18} aria-hidden />
            Start a session
          </button>
          <button
            type="button"
            className="flex min-h-[44px] items-center justify-center gap-2"
            onClick={() => useUIStore.getState().setRightPanelTab(workspaceId, "files")}
          >
            <Folder size={18} aria-hidden />
            Browse files
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-1 items-center justify-center px-6 pb-12 pt-10">
      <div className="flex w-full max-w-sm flex-col gap-7">
        <div className="flex flex-col gap-0.5">
          <ActionRow
            icon={<Terminal className="size-4" />}
            label="Open terminal"
            actionId="newTab"
            onClick={handleOpenTerminal}
          />
          <ActionRow
            icon={<Globe className="size-4" />}
            label="Open browser"
            onClick={handleOpenBrowser}
          />
          <ActionRow
            icon={<ExternalLink className="size-4" />}
            label="Open in editor"
            onClick={handleOpenInEditor}
          />
          <ActionRow
            icon={<Search className="size-4" />}
            label="Search files"
            actionId="fileSearch"
            onClick={handleSearchFiles}
          />
        </div>

        {/* Delete / close workspace — the label matches the action the
            backend will actually take: only a per-branch worktree is
            deleted (files removed); everything else is closed. */}
        <button
          type="button"
          onClick={handleDeleteWorkspace}
          className={
            canRemoveWorktree
              ? "flex h-6 items-center gap-2 self-start rounded-sm px-2 text-label text-subtle-foreground transition-colors duration-100 hover:bg-bad-soft hover:text-bad"
              : "flex h-6 items-center gap-2 self-start rounded-sm px-2 text-label text-subtle-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground"
          }
        >
          {canRemoveWorktree ? <Trash2 className="size-3" /> : <X className="size-3" />}
          {canRemoveWorktree ? "Delete workspace" : "Close workspace"}
        </button>
      </div>
    </div>
  );
}
