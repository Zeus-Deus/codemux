import { useState, useMemo } from "react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Button } from "@/components/ui/button";
import {
  GitBranch,
  Globe,
  ArrowUpRight,
  FolderGit,
  ChevronDown,
  CornerDownRight,
} from "lucide-react";
import { cn } from "@/lib/utils";
import type { BranchDetail, WorktreeInfo } from "@/tauri/types";
import { Spinner } from "@/components/ui/spinner";

function formatRelativeTime(unixSeconds: number): string {
  const now = Math.floor(Date.now() / 1000);
  const diff = now - unixSeconds;
  if (diff < 60) return "now";
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  const years = Math.floor(months / 12);
  return `${years}y`;
}

type FilterMode = "all" | "worktrees";

// Stable defaults for optional Map/Set props (avoids new allocations per render)
const EMPTY_BRANCH_MAP = new Map<string, string>();
const EMPTY_PR_SET = new Set<string>();

interface BranchPickerProps {
  baseBranch: string;
  branches: BranchDetail[];
  loading: boolean;
  /** Local refs are listed; a background `git fetch` may still add rows. */
  syncing?: boolean;
  onSelectBase: (branch: string) => void;
  /** When workspace-aware callbacks are omitted, the picker runs in base-only selection mode */
  worktrees?: WorktreeInfo[];
  branchWorkspaceMap?: Map<string, string>;
  prBranches?: Set<string>;
  currentBranch?: string | null;
  /**
   * The repo's actual default branch (from `origin/HEAD`). Used to drive
   * the "default" badge and Fork/Open primary-action heuristics. When
   * omitted or `null` (caller hasn't resolved it yet, or doesn't pass it
   * — e.g. project-onboarding), we fall back to the legacy
   * `main`/`master` heuristic so the badge still renders for the common
   * case.
   */
  defaultBranchName?: string | null;
  onOpenWorkspace?: (workspaceId: string) => void;
  onImportWorktree?: (path: string, branch: string) => void;
  onCreateOnCurrent?: () => void;
  onOpenExisting?: (branch: string) => void;
  isOpenMode?: boolean;
}

export function BranchPicker({
  baseBranch,
  branches,
  loading,
  syncing = false,
  onSelectBase,
  worktrees = [],
  branchWorkspaceMap = EMPTY_BRANCH_MAP,
  prBranches = EMPTY_PR_SET,
  currentBranch = null,
  defaultBranchName = null,
  onOpenWorkspace,
  onImportWorktree,
  onCreateOnCurrent,
  onOpenExisting,
  isOpenMode,
}: BranchPickerProps) {
  // Centralized "is this the repo's default branch?" check. Prefers the
  // caller-provided detected default (read from `origin/HEAD`) and falls
  // back to the legacy hardcoded names when no detected value is
  // available — keeps the badge/Fork-action useful for callers that
  // haven't been wired up to `useDefaultBranch` yet.
  const isDefaultBranch = (name: string): boolean => {
    if (defaultBranchName) return name === defaultBranchName;
    return name === "main" || name === "master";
  };
  const [open, setOpen] = useState(false);
  const [filterMode, setFilterMode] = useState<FilterMode>("all");
  const [search, setSearch] = useState("");

  // Base-only mode: no workspace context, simplified UI with single "Select" action
  const baseOnly = !onOpenWorkspace;

  // Reset state when popover closes
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setFilterMode("all");
      setSearch("");
    }
  };

  // Build a set of branch names that have a worktree on disk
  const worktreeBranches = useMemo(() => {
    const set = new Set<string>();
    for (const wt of worktrees) {
      if (wt.branch) set.add(wt.branch);
    }
    return set;
  }, [worktrees]);

  // Find worktree for a given branch name
  const findWorktree = (name: string): WorktreeInfo | undefined =>
    worktrees.find((wt) => wt.branch === name);

  // Branches visible in current tab
  const tabBranches = useMemo(() => {
    if (filterMode === "all") return branches;
    return branches.filter(
      (b) => worktreeBranches.has(b.name) || branchWorkspaceMap.has(b.name),
    );
  }, [branches, filterMode, worktreeBranches, branchWorkspaceMap]);

  // Counts for tab badges
  const allCount = branches.length;
  const worktreeCount = useMemo(
    () =>
      branches.filter(
        (b) => worktreeBranches.has(b.name) || branchWorkspaceMap.has(b.name),
      ).length,
    [branches, worktreeBranches, branchWorkspaceMap],
  );

  // Handle primary action on a branch row (Enter key or click)
  const handlePrimaryAction = (branch: BranchDetail) => {
    if (baseOnly) {
      onSelectBase(branch.name);
      setOpen(false);
      return;
    }

    const wsId = branchWorkspaceMap.get(branch.name);
    if (wsId) {
      // Workspace is open — switch to it
      onOpenWorkspace?.(wsId);
      setOpen(false);
      return;
    }

    const wt = findWorktree(branch.name);
    if (wt) {
      // Worktree exists but no workspace — import it
      onImportWorktree?.(wt.path, branch.name);
      setOpen(false);
      return;
    }

    if (branch.name === currentBranch) {
      // Current branch — create workspace on existing checkout
      onCreateOnCurrent?.();
      setOpen(false);
      return;
    }

    // Default branch — fork is the primary action
    const isDefault = isDefaultBranch(branch.name);
    if (isDefault) {
      onSelectBase(branch.name);
      setOpen(false);
      return;
    }

    // Other branches — open existing is the primary action
    onOpenExisting?.(branch.name);
    setOpen(false);
  };

  // Handle secondary action (Ctrl+Enter or explicit button)
  const handleSecondaryAction = (
    e: React.MouseEvent | React.KeyboardEvent,
    branch: BranchDetail,
  ) => {
    e.stopPropagation();
    const isDefault = isDefaultBranch(branch.name);
    const hasWorkspace = branchWorkspaceMap.has(branch.name);
    const hasWt = !!findWorktree(branch.name);
    // "Open" is only valid when the branch has no worktree yet
    if (isDefault && !hasWorkspace && !hasWt) {
      onOpenExisting?.(branch.name);
    } else {
      onSelectBase(branch.name);
    }
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`${isOpenMode ? "Branch" : "Base branch"}: ${baseBranch}`}
          className="-mx-1.5 inline-flex h-7 min-w-0 items-center gap-1.5 rounded-sm px-1.5 font-mono text-label text-foreground transition-colors duration-100 hover:bg-sel"
          title={baseBranch}
        >
          {isOpenMode && <CornerDownRight className="size-3 text-muted-foreground" />}
          <span className="max-w-[200px] truncate">{baseBranch}</span>
          <ChevronDown className="size-3 text-subtle-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent aria-label="Choose branch" className="w-[420px] p-0" align="start">
        <Command
          label="Search branches"
          shouldFilter={false}
          onKeyDown={baseOnly ? undefined : (e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              const active = e.currentTarget.querySelector<HTMLElement>('[data-selected="true"]');
              const name = active?.getAttribute("data-value");
              if (name) {
                const branch = branches.find((b) => b.name === name);
                if (branch) handleSecondaryAction(e, branch);
              }
            }
          }}
        >
          <CommandInput
            placeholder="Search branches…"
            className="h-8"
            value={search}
            onValueChange={setSearch}
          />

          {/* Tab bar — hidden in base-only mode */}
          {!baseOnly && <div className="mx-1.5 mt-1 mb-1 flex items-center gap-0.5">
            <button
              type="button"
              aria-pressed={filterMode === "all"}
              className={cn(FILTER_CLASS, filterMode === "all" && FILTER_ON_CLASS)}
              onClick={() => setFilterMode("all")}
            >
              All{" "}
              <span className="text-caption text-subtle-foreground tabular-nums">{allCount}</span>
            </button>
            <button
              type="button"
              aria-pressed={filterMode === "worktrees"}
              className={cn(FILTER_CLASS, filterMode === "worktrees" && FILTER_ON_CLASS)}
              onClick={() => setFilterMode("worktrees")}
            >
              Worktrees{" "}
              <span className="text-caption text-subtle-foreground tabular-nums">{worktreeCount}</span>
            </button>
            {syncing && !loading && (
              <span
                className="ml-auto flex shrink-0 items-center gap-1 px-1.5 text-caption text-muted-foreground"
                title="Fetching from origin. New remote branches appear when it finishes."
              >
                <Spinner className="size-3" aria-hidden />
                Syncing
              </span>
            )}
          </div>}

          <CommandList
            className="max-h-[340px] overflow-y-auto thin-scrollbar [scrollbar-gutter:stable]"
            onWheel={(e) => e.stopPropagation()}
          >
            {loading ? (
              <div role="status" className="flex items-center justify-center py-8 text-label text-muted-foreground">
                <Spinner className="mr-2 size-3.5" aria-hidden />
                Loading branches…
              </div>
            ) : (
              <>
                <CommandEmpty>
                  {filterMode === "worktrees"
                    ? "No active worktrees"
                    : "No branches match"}
                </CommandEmpty>
                <CommandGroup>
                  {tabBranches
                    .filter(
                      (b) =>
                        !search ||
                        b.name
                          .toLowerCase()
                          .includes(search.toLowerCase()),
                    )
                    .map((branch) => {
                      const wsId = branchWorkspaceMap.get(branch.name);
                      const wt = findWorktree(branch.name);
                      const hasOpenWorkspace = !!wsId;
                      const hasWorktree = !!wt;
                      const hasPr = prBranches.has(branch.name);
                      const isDefault = isDefaultBranch(branch.name);

                      // Determine action labels based on branch state
                      const hasAnyWorktree = hasOpenWorkspace || hasWorktree;
                      // This row is the repo's currently-checked-out
                      // branch and has nothing attached yet, so
                      // `handlePrimaryAction` takes the
                      // `onCreateOnCurrent` path: it works IN the
                      // existing checkout instead of cutting a worktree.
                      // The label has to say so — it previously read
                      // "Open" (or, when the current branch was also the
                      // default, "Fork", which claimed the opposite of
                      // what the click did).
                      const isCurrentCheckout =
                        !baseOnly && !hasAnyWorktree && branch.name === currentBranch;
                      const primaryLabel = baseOnly ? "Select"
                        : hasOpenWorkspace ? "Focus"
                        : isCurrentCheckout ? "Open here"
                        : (isDefault && !hasAnyWorktree) ? "Fork"
                        : "Open";
                      const secondaryLabel = (!hasAnyWorktree && isDefault) ? "Open" : "Fork";

                      // In base-only mode, all rows use hover-reveal; in full mode, default branch always shows actions
                      const alwaysShowActions = !baseOnly && isDefault;

                      return (
                        <CommandItem
                          key={branch.name}
                          value={branch.name}
                          onSelect={() => handlePrimaryAction(branch)}
                          className="group/row h-8 gap-2 px-2"
                        >
                          {/* Icon */}
                          <BranchIcon
                            hasWorkspace={hasOpenWorkspace}
                            hasWorktree={hasWorktree}
                            isLocal={branch.is_local}
                          />

                          {/* Name */}
                          <span className="min-w-16 flex-1 truncate font-mono text-label">
                            {branch.name}
                          </span>

                          {/* Badges */}
                          {branch.name === currentBranch && (
                            // Nothing else in this list identified the
                            // checked-out branch, so the row whose
                            // primary action behaves differently looked
                            // identical to every other row.
                            <BranchTag>checked out</BranchTag>
                          )}
                          {isDefault && (
                            <BranchTag>default</BranchTag>
                          )}
                          {hasPr && (
                            <BranchTag>PR</BranchTag>
                          )}
                          {hasOpenWorkspace && (
                            <BranchTag>active</BranchTag>
                          )}

                          {/* Timestamp — visible at rest, swapped for the
                              actions on hover and on the keyboard-selected
                              row, so arrowing shows what Enter will do. */}
                          {!alwaysShowActions && (
                            <span className="shrink-0 text-caption tabular-nums text-subtle-foreground group-hover/row:hidden group-data-[selected=true]/row:hidden">
                              {formatRelativeTime(branch.last_commit_unix)}
                            </span>
                          )}

                          {/* Action buttons */}
                          <span className={cn(
                            "items-center gap-1 shrink-0",
                            alwaysShowActions
                              ? "flex"
                              : "hidden group-hover/row:flex group-data-[selected=true]/row:flex",
                          )}>
                            <Button
                              type="button"
                              size="xs"
                              onClick={(e) => {
                                e.stopPropagation();
                                handlePrimaryAction(branch);
                              }}
                            >
                              {primaryLabel}
                              <kbd className="font-mono text-caption font-normal">↵</kbd>
                            </Button>
                            {!baseOnly && <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              onClick={(e) => handleSecondaryAction(e, branch)}
                            >
                              {secondaryLabel}
                              <kbd className="font-mono text-caption font-normal text-subtle-foreground">⌃↵</kbd>
                            </Button>}
                          </span>
                        </CommandItem>
                      );
                    })}
                </CommandGroup>
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

const FILTER_CLASS =
  "inline-flex h-6.5 items-center gap-1.5 rounded-control px-2.5 text-label text-muted-foreground transition-colors duration-100 hover:text-foreground";
const FILTER_ON_CLASS = "bg-sel font-semibold text-foreground";

/** A neutral tag on a branch row: checked out, default, PR, active. */
function BranchTag({ children }: { children: React.ReactNode }) {
  return (
    <span className="shrink-0 text-caption text-subtle-foreground">
      {children}
    </span>
  );
}

function BranchIcon({
  hasWorkspace,
  hasWorktree,
  isLocal,
}: {
  hasWorkspace: boolean;
  hasWorktree: boolean;
  isLocal: boolean;
}) {
  if (hasWorkspace) {
    return <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (hasWorktree) {
    return <FolderGit className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (isLocal) {
    return <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  return <Globe className="size-3.5 shrink-0 text-muted-foreground" />;
}
