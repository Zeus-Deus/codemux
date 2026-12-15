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
import { compactRelativeTime } from "@/lib/relative-time";
import type { BranchDetail, WorktreeInfo } from "@/tauri/types";
import { Spinner } from "@/components/ui/spinner";

type FilterMode = "all" | "worktrees";

const EMPTY_BRANCH_MAP = new Map<string, string>();
const EMPTY_PR_SET = new Set<string>();

interface BranchPickerProps {
  baseBranch: string;
  branches: BranchDetail[];
  loading: boolean;
  syncing?: boolean;
  onSelectBase: (branch: string) => void;
  worktrees?: WorktreeInfo[];
  branchWorkspaceMap?: Map<string, string>;
  prBranches?: Set<string>;
  currentBranch?: string | null;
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
  const isDefaultBranch = (name: string): boolean => {
    if (defaultBranchName) return name === defaultBranchName;
    return name === "main" || name === "master";
  };
  const [open, setOpen] = useState(false);
  const [filterMode, setFilterMode] = useState<FilterMode>("all");
  const [search, setSearch] = useState("");

  const baseOnly = !onOpenWorkspace;

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setFilterMode("all");
      setSearch("");
    }
  };

  const worktreeBranches = useMemo(() => {
    const set = new Set<string>();
    for (const wt of worktrees) {
      if (wt.branch) set.add(wt.branch);
    }
    return set;
  }, [worktrees]);

  const findWorktree = (name: string): WorktreeInfo | undefined =>
    worktrees.find((wt) => wt.branch === name);

  const tabBranches = useMemo(() => {
    if (filterMode === "all") return branches;
    return branches.filter(
      (b) => worktreeBranches.has(b.name) || branchWorkspaceMap.has(b.name),
    );
  }, [branches, filterMode, worktreeBranches, branchWorkspaceMap]);

  const allCount = branches.length;
  const worktreeCount = useMemo(
    () =>
      branches.filter(
        (b) => worktreeBranches.has(b.name) || branchWorkspaceMap.has(b.name),
      ).length,
    [branches, worktreeBranches, branchWorkspaceMap],
  );

  const handlePrimaryAction = (branch: BranchDetail) => {
    if (baseOnly) {
      onSelectBase(branch.name);
      setOpen(false);
      return;
    }

    const wsId = branchWorkspaceMap.get(branch.name);
    if (wsId) {
      onOpenWorkspace?.(wsId);
      setOpen(false);
      return;
    }

    const wt = findWorktree(branch.name);
    if (wt) {
      onImportWorktree?.(wt.path, branch.name);
      setOpen(false);
      return;
    }

    if (branch.name === currentBranch) {
      onCreateOnCurrent?.();
      setOpen(false);
      return;
    }

    const isDefault = isDefaultBranch(branch.name);
    if (isDefault) {
      onSelectBase(branch.name);
      setOpen(false);
      return;
    }

    onOpenExisting?.(branch.name);
    setOpen(false);
  };

  const handleSecondaryAction = (
    e: React.MouseEvent | React.KeyboardEvent,
    branch: BranchDetail,
  ) => {
    e.stopPropagation();
    const isDefault = isDefaultBranch(branch.name);
    const hasWorkspace = branchWorkspaceMap.has(branch.name);
    const hasWt = !!findWorktree(branch.name);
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

                      const hasAnyWorktree = hasOpenWorkspace || hasWorktree;
                      const isCurrentCheckout =
                        !baseOnly && !hasAnyWorktree && branch.name === currentBranch;
                      const primaryLabel = baseOnly ? "Select"
                        : hasOpenWorkspace ? "Focus"
                        : isCurrentCheckout ? "Open here"
                        : (isDefault && !hasAnyWorktree) ? "Fork"
                        : "Open";
                      const secondaryLabel = (!hasAnyWorktree && isDefault) ? "Open" : "Fork";

                      const alwaysShowActions = !baseOnly && isDefault;

                      return (
                        <CommandItem
                          key={branch.name}
                          value={branch.name}
                          onSelect={() => handlePrimaryAction(branch)}
                          className="group/row h-8 gap-2 px-2"
                        >
                          <BranchIcon
                            hasWorkspace={hasOpenWorkspace}
                            hasWorktree={hasWorktree}
                            isLocal={branch.is_local}
                          />

                          <span className="min-w-16 flex-1 truncate font-mono text-label">
                            {branch.name}
                          </span>

                          {branch.name === currentBranch && (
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

                          {!alwaysShowActions && (
                            <span className="shrink-0 text-caption tabular-nums text-subtle-foreground group-hover/row:hidden group-data-[selected=true]/row:hidden">
                              {compactRelativeTime(branch.last_commit_unix)}
                            </span>
                          )}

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
