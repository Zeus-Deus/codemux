import { Checkbox } from "@/components/ui/checkbox";
import { useCanImportLocalSessions } from "@/components/chat/LocalSessionImportEntry";
import { useMemo, useRef, useState } from "react";

import { AlertTriangle, ArchiveRestore, Search, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { relativeTime } from "@/lib/relative-time";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import {
  deleteArchivedWorkspace,
  unarchiveWorkspace,
} from "@/tauri/commands";
import type { ArchivedWorkspaceSnapshot } from "@/tauri/types";
import {
  projectDisplayName,
  resolveProjectRoot,
  useAppStore,
  useHomeDir,
} from "@/stores/app-store";
import { useForceDelete } from "@/hooks/use-force-delete";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { Eyebrow } from "@/components/ui/eyebrow";
import { WorktreeCleanupSettings } from "@/components/worktree-cleanup/worktree-cleanup-settings";
import { useUIStore } from "@/stores/ui-store";
import { SettingRow } from "./settings-primitives";

/**
 * Settings → Archive.
 *
 * Lists every archived workspace grouped by project. Archiving is
 * non-destructive — files, branches, and worktrees stay on disk — so
 * each entry offers:
 *   - Unarchive: restore the workspace to the sidebar (backend also
 *     activates it).
 *   - Delete…: drop the archive entry, optionally deleting the worktree
 *     (and branch) from disk. A dirty worktree rejects with a message
 *     matching /use force/i; the dialog escalates in place to a
 *     "Force delete" button instead of closing (same state machine as
 *     the sidebar's delete dialog).
 *   - Protected repo-root entries only ever offer "Remove from archive"
 *     — the entry disappears, the files are never touched.
 *
 * A paired browser or phone only gets Unarchive: deleting archived
 * workspaces is desktop-only (web_remote/policy.rs does not allow it).
 */

// Stable empty-array fallback so the zustand selector doesn't hand out a
// fresh reference (→ re-render) on every snapshot tick without the field.
const NO_ARCHIVED: ArchivedWorkspaceSnapshot[] = [];

const STALE_AFTER_SECONDS = 30 * 86_400;

interface ProjectGroup {
  path: string;
  label: string;
  entries: ArchivedWorkspaceSnapshot[];
}

/**
 * Subscribe to the archived-workspace list without churning on every
 * app-state emit. The backend replaces `appState` wholesale many times
 * a second (token streaming, git polls, …), so a naive
 * `s.appState?.archived_workspaces` selector would re-render this panel
 * on every tick. Same memoized-selector pattern as zustand's
 * `useShallow`, but with archive-list equality: the previous array is
 * kept whenever the archive_id sequence (length + ids) is unchanged —
 * archive entries are immutable once created, so id-identity is
 * content-identity.
 */
function useArchivedWorkspaces(): ArchivedWorkspaceSnapshot[] {
  const prevRef = useRef<ArchivedWorkspaceSnapshot[]>(NO_ARCHIVED);
  return useAppStore((s) => {
    const next = s.appState?.archived_workspaces ?? NO_ARCHIVED;
    const prev = prevRef.current;
    const sameIds =
      prev === next ||
      (prev.length === next.length &&
        next.every((e, i) => e.archive_id === prev[i].archive_id));
    if (!sameIds) prevRef.current = next;
    return prevRef.current;
  });
}

/** Case-insensitive match on everything an entry row shows, plus its path,
 *  so a half-remembered name, branch or directory all find it. */
function archiveEntryMatches(
  entry: ArchivedWorkspaceSnapshot,
  projectLabel: string,
  needle: string,
): boolean {
  if (needle === "") return true;
  return [entry.title, entry.git_branch, projectLabel, entry.worktree_path ?? entry.cwd]
    .some((field) => field?.toLowerCase().includes(needle));
}

function isRootEntry(entry: ArchivedWorkspaceSnapshot): boolean {
  return entry.protected || entry.workspace_kind === "main";
}

/** Delete / remove-entry confirmation for one archive entry.
 *
 *  For protected roots the backend refuses worktree deletion, so the
 *  dialog offers entry removal only — no checkboxes, files untouched.
 *  For worktree entries the first Delete goes out with
 *  `forceDelete: false`; a dirty-worktree rejection matching /use force/i
 *  keeps the dialog open, shows the backend's message verbatim, and
 *  flips the button to "Force delete" (which reissues with
 *  `forceDelete: true`). Any other error → toast + close. */
function DeleteArchivedDialog({
  entry,
  open,
  onOpenChange,
}: {
  entry: ArchivedWorkspaceSnapshot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const isRoot = isRootEntry(entry);
  const hasWorktree = !isRoot && entry.worktree_path !== null;
  const [deleteWorktree, setDeleteWorktree] = useState(false);
  const [deleteBranch, setDeleteBranch] = useState(true);

  const { forceMessage, confirm, reset } = useForceDelete({
    run: (force) =>
      deleteArchivedWorkspace(
        entry.archive_id,
        hasWorktree && deleteWorktree,
        hasWorktree && deleteWorktree && deleteBranch,
        force,
      ),
    onDone: () => {
      toast.success(
        isRoot
          ? `Removed "${entry.title}" from the archive`
          : `Deleted "${entry.title}"`,
      );
      handleOpenChange(false);
    },
    onError: (message) => {
      toast.error("Delete failed", { description: message });
      handleOpenChange(false);
    },
  });

  function handleOpenChange(next: boolean) {
    if (!next) {
      reset();
      setDeleteWorktree(false);
      setDeleteBranch(true);
    }
    onOpenChange(next);
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent showCloseButton={false} className="max-w-90">
        <DialogHeader>
          <DialogTitle className="text-body">
            {isRoot
              ? <>Remove &ldquo;{entry.title}&rdquo; from archive?</>
              : <>Delete &ldquo;{entry.title}&rdquo;?</>}
          </DialogTitle>
          <DialogDescription>
            {isRoot
              ? "Removes this entry from the archive. The repository files on disk are never touched."
              : "Removes this entry from the archive. Optionally delete its worktree directory from disk as well."}
          </DialogDescription>
        </DialogHeader>

        {forceMessage !== null && (
          <div className="flex items-center gap-2 text-label text-muted-foreground">
            <AlertTriangle className="size-3.5 shrink-0" />
            {forceMessage}
          </div>
        )}

        {hasWorktree && (
          <div className="space-y-2">
            <label className="flex items-center gap-2 cursor-pointer select-none">
              <Checkbox
                checked={deleteWorktree}
                onCheckedChange={(checked) => setDeleteWorktree(checked === true)}
              />
              <span className="text-label text-muted-foreground">
                Also delete worktree from disk
              </span>
            </label>
            {deleteWorktree && (
              <label className="ml-6 flex items-center gap-2 cursor-pointer select-none">
                <Checkbox
                  checked={deleteBranch}
                  onCheckedChange={(checked) => setDeleteBranch(checked === true)}
                />
                <span className="text-label text-muted-foreground">
                  Also delete local branch
                </span>
              </label>
            )}
          </div>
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
            variant={isRoot ? "secondary" : "destructive"}
            size="sm"
            onClick={() => void confirm()}
          >
            {forceMessage !== null
              ? "Force delete"
              : isRoot
                ? "Remove"
                : "Delete"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ArchivedEntryRow({
  entry,
  onDeleteRequest,
}: {
  entry: ArchivedWorkspaceSnapshot;
  onDeleteRequest: () => void;
}) {
  const [unarchiving, setUnarchiving] = useState(false);
  const remote = isRemoteClient();
  const isRoot = isRootEntry(entry);
  const archivedDate = new Date(entry.archived_at * 1000);
  const isStale =
    Date.now() / 1000 - entry.archived_at > STALE_AFTER_SECONDS;

  const handleUnarchive = async () => {
    setUnarchiving(true);
    try {
      await unarchiveWorkspace(entry.archive_id);
      toast.success(`Restored "${entry.title}"`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error("Unarchive failed", { description: message });
    } finally {
      setUnarchiving(false);
    }
  };

  return (
    <div className="group/archive flex min-h-12 items-center justify-between gap-4 rounded-control px-2 py-1.5 transition-colors duration-100 hover:bg-sel">
      <div className="min-w-0 space-y-0.5">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-body-sm font-medium text-foreground">
            {entry.title}
          </span>
          {isRoot && (
            <span className="shrink-0 text-caption text-subtle-foreground">
              Repo root
            </span>
          )}
          {entry.git_branch && (
            <span className="max-w-48 shrink-0 truncate font-mono text-caption text-subtle-foreground">
              {entry.git_branch}
            </span>
          )}
          {isStale && (
            <span
              className="shrink-0 text-caption text-subtle-foreground"
              title="Archived more than 30 days ago"
            >
              Stale
            </span>
          )}
        </div>
        <p className="truncate text-label text-subtle-foreground">
          Archived {relativeTime(archivedDate)}
        </p>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        <Button
          variant="outline"
          size="sm"
          disabled={unarchiving}
          onClick={() => void handleUnarchive()}
        >
          <ArchiveRestore className="size-3.5" />
          Unarchive
        </Button>
        {remote ? null : isRoot ? (
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground"
            onClick={onDeleteRequest}
          >
            Remove from archive
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground hover:bg-bad-soft hover:text-bad"
            aria-label={`Delete archived workspace "${entry.title}"`}
            onClick={onDeleteRequest}
          >
            <Trash2 className="size-3.5" />
          </Button>
        )}
      </div>
    </div>
  );
}

export function ArchiveSection() {
  const archived = useArchivedWorkspaces();
  const homeDir = useHomeDir();
  const [deleteTarget, setDeleteTarget] =
    useState<ArchivedWorkspaceSnapshot | null>(null);
  const [search, setSearch] = useState("");
  const needle = search.trim().toLowerCase();

  // Group keys and labels come from the store's shared helpers
  // (`resolveProjectRoot` / `projectDisplayName`) so this panel names
  // projects exactly like the sidebar grouping does (same root
  // derivation, same "Home" special case).
  const groups: ProjectGroup[] = useMemo(() => {
    const byRoot = new Map<string, ArchivedWorkspaceSnapshot[]>();
    for (const entry of archived) {
      const root = resolveProjectRoot(entry);
      const list = byRoot.get(root);
      if (list) list.push(entry);
      else byRoot.set(root, [entry]);
    }
    return [...byRoot.entries()].map(([path, entries]) => ({
      path,
      label: projectDisplayName(path, homeDir),
      // Newest archives first within a project.
      entries: [...entries].sort((a, b) => b.archived_at - a.archived_at),
    }));
  }, [archived, homeDir]);

  const shownGroups = useMemo(
    () =>
      groups
        .map((group) => ({
          ...group,
          entries: group.entries.filter((entry) =>
            archiveEntryMatches(entry, group.label, needle),
          ),
        }))
        .filter((group) => group.entries.length > 0),
    [groups, needle],
  );

  if (archived.length === 0) {
    return (
      <div className="space-y-8">
        <div>
          <ImportRecentChatsRow />
          <WorktreeCleanupSettings />
        </div>
        <div className="space-y-0.5">
        <p className="text-body-sm font-medium text-foreground">
          No archived workspaces
        </p>
        <p className="max-w-prose text-label text-subtle-foreground">
          Archive a workspace from the sidebar to park it here without
          touching its files.
        </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-8">
      <div>
        <ImportRecentChatsRow />
        <WorktreeCleanupSettings />
      </div>
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground" />
        <Input
          placeholder="Search archived workspaces…"
          aria-label="Search archived workspaces"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="pl-8"
        />
      </div>
      {shownGroups.length === 0 && (
        <p className="text-body-sm text-subtle-foreground" data-testid="archive-no-matches">
          No archived workspaces match &ldquo;{search.trim()}&rdquo;
        </p>
      )}
      {shownGroups.map((group, idx) => (
        <section key={group.path} className={cn(idx === 0 && "mt-0")}>
          <Eyebrow className="mb-1" title={group.path}>
            {group.label}
          </Eyebrow>
          <div className="-mx-2">
            {group.entries.map((entry) => (
              <ArchivedEntryRow
                key={entry.archive_id}
                entry={entry}
                onDeleteRequest={() => setDeleteTarget(entry)}
              />
            ))}
          </div>
        </section>
      ))}
      {isRemoteClient() && (
        <p className="text-label text-subtle-foreground">
          Delete archived workspaces from the Codemux desktop app.
        </p>
      )}

      {deleteTarget && (
        <DeleteArchivedDialog
          // Key by entry so per-open checkbox/escalation state never
          // leaks between entries.
          key={deleteTarget.archive_id}
          entry={deleteTarget}
          open
          onOpenChange={(next) => {
            if (!next) setDeleteTarget(null);
          }}
        />
      )}
    </div>
  );
}

/** Importing copies chat history from this computer, so the row only shows
 *  where that is possible. */
function ImportRecentChatsRow() {
  const canImport = useCanImportLocalSessions();
  const setOpen = useUIStore((s) => s.setShowLocalSessionImport);
  if (!canImport) return null;
  return (
    <SettingRow
      label="Recent chats"
      description="Copy recent Claude Code and Codex chats from this computer into read-only conversations."
    >
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        Import recent chats
      </Button>
    </SettingRow>
  );
}
