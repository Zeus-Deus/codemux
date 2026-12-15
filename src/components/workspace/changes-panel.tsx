import { isRemoteClient } from "@/components/remote/is-remote-client";
import { useState, useEffect, useCallback, useRef, useMemo, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
} from "@/components/ui/dropdown-menu";
import { MENU_ROW, MENU_ROW_META, MENU_SECTION_LABEL } from "@/components/ui/menu-chrome";
import { Kbd } from "@/components/ui/kbd";
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "@/components/ui/tooltip";
import {
  Sparkles,
  GitBranch,
  ArrowUp,
  ArrowDown,
  ArrowUpDown,
  Download,
  Trash2,
  Plus,
  Minus,
  Check,
  ChevronDown,
  AlertTriangle,
  Pencil,
  Undo2,
  Archive,
  ArchiveRestore,
  Send,
} from "lucide-react";
import {
  getGitStatus,
  getGitBranchInfo,
  gitStageFiles,
  gitUnstageFiles,
  gitCommitChanges,
  gitPushChanges,
  gitPullChanges,
  gitFetchChanges,
  gitDiscardFile,
  gitAmendCommit,
  gitUndoLastCommit,
  gitStashPush,
  gitStashPop,
  getMergeState,
  abortMerge,
  continueMerge,
  createTab,
  activateTab,
  checkClaudeAvailable,
} from "@/tauri/commands";
import { toast } from "@/lib/toast";
import { keepIfUnchanged } from "@/lib/poll-equality";
import { useQueryClient } from "@tanstack/react-query";
import { useDiffStore } from "@/stores/diff-store";
import { useAppStore, useHomeDir } from "@/stores/app-store";
import { useAiCommitStore } from "@/stores/ai-commit-store";
import { showNoGitState, useInitializeGit } from "@/hooks/use-initialize-git";
import { cn } from "@/lib/utils";
import { aiTextCliSelection, utilitySelectionFromStores } from "@/lib/utility-agent";
import type {
  WorkspaceSnapshot,
  GitFileStatus,
  GitBranchInfo,
  MergeState,
} from "@/tauri/types";
import { Eyebrow } from "@/components/ui/eyebrow";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { Spinner } from "@/components/ui/spinner";
import { useDelayedPending } from "@/hooks/use-delayed-pending";
import { useMobileLayout } from "@/hooks/use-mobile-layout";

export type ChangesSectionFilter = "all" | "staged" | "unstaged" | "conflicts";

interface Props {
  workspace: WorkspaceSnapshot;
  refreshKey?: number;
  sectionFilter?: ChangesSectionFilter;
  onOpenDiff?: (filePath: string, staged: boolean) => void;
  returnFocusPath?: string | null;
  headerActions?: ReactNode;
  selectedFile?: { path: string; staged: boolean } | null;
  renderInlineDiff?: (onBack: () => void) => ReactNode;
}

const STATUS_WORD: Record<string, string> = {
  added: "Added",
  deleted: "Deleted",
  renamed: "Renamed",
  copied: "Copied",
  untracked: "Untracked",
  conflicted: "Conflict",
};

function fileName(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}

function focusSiblingRow(row: HTMLElement, step: 1 | -1): boolean {
  const list = row.closest("[data-changes-list]");
  if (!list) return false;
  const rows = Array.from(list.querySelectorAll<HTMLElement>("[data-file-row]"));
  const next = rows[rows.indexOf(row) + step];
  next?.focus();
  return !!next;
}

function handFocusOn(row: HTMLElement) {
  if (!focusSiblingRow(row, 1)) focusSiblingRow(row, -1);
}

function FileRow({
  file,
  staged,
  cwd,
  onRefresh,
  onOpenDiff,
  selected,
}: {
  file: GitFileStatus;
  staged: boolean;
  cwd: string;
  onRefresh: () => void;
  onOpenDiff: (filePath: string, staged: boolean) => void;
  selected: boolean;
}) {
  const canDiscard = !isRemoteClient();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const name = fileName(file.path);
  const dir = file.path.length > name.length ? file.path.slice(0, -name.length - 1) : "";

  useEffect(
    () => () => {
      if (confirmTimer.current) clearTimeout(confirmTimer.current);
    },
    [],
  );

  const toggleStage = async () => {
    try {
      if (staged) await gitUnstageFiles(cwd, [file.path]);
      else await gitStageFiles(cwd, [file.path]);
      onRefresh();
    } catch (err) {
      toast.failure(staged ? "Couldn't unstage the file" : "Couldn't stage the file", err);
    }
  };

  const discard = async () => {
    if (confirmTimer.current) clearTimeout(confirmTimer.current);
    if (!confirmDiscard) {
      setConfirmDiscard(true);
      confirmTimer.current = setTimeout(() => setConfirmDiscard(false), 3000);
      return;
    }
    try {
      await gitDiscardFile(cwd, file.path);
      onRefresh();
    } catch (err) {
      toast.failure("Couldn't discard the changes", err);
    }
    setConfirmDiscard(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || e.ctrlKey || e.metaKey || e.altKey) return;
    const row = e.currentTarget;
    switch (e.key) {
      case "Enter":
      case " ":
        e.preventDefault();
        onOpenDiff(file.path, staged);
        return;
      case "ArrowDown":
      case "ArrowUp":
        e.preventDefault();
        focusSiblingRow(row, e.key === "ArrowDown" ? 1 : -1);
        return;
      case "s":
      case "S":
        e.preventDefault();
        handFocusOn(row);
        void toggleStage();
        return;
      case "Delete":
      case "Backspace":
        if (!canDiscard) return;
        e.preventDefault();
        if (confirmDiscard) handFocusOn(row);
        void discard();
        return;
    }
  };

  const word = STATUS_WORD[file.status];
  const conflict = file.status === "conflicted";

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          role="button"
          tabIndex={0}
          data-file-row
          data-path={file.path}
          aria-current={selected ? "true" : undefined}
          data-confirm-discard={confirmDiscard ? "true" : undefined}
          onClick={() => onOpenDiff(file.path, staged)}
          onKeyDown={handleKeyDown}
          className={cn(
            "group/file relative flex h-7.5 cursor-default items-center gap-2 rounded-sm px-2 transition-colors duration-150",
            confirmDiscard ? "bg-bad-soft" : selected ? "bg-sel" : "hover:bg-sel",
          )}
        >
          <span data-change-path className="flex min-w-0 flex-1 items-baseline gap-2">
            <span
              className={cn(
                "shrink-0 truncate text-body-sm text-foreground",
                selected ? "font-semibold" : "font-medium",
              )}
            >
              {name}
            </span>
            {dir && (
              <span className="min-w-0 truncate text-label text-subtle-foreground">{dir}</span>
            )}
          </span>
          <span data-change-stats className="flex shrink-0 items-center gap-2 transition-opacity duration-150 group-hover/file:opacity-0 group-focus-within/file:opacity-0">
            {word && (
              <span
                className={cn(
                  "flex items-center gap-1 text-label",
                  conflict ? "text-bad" : "text-subtle-foreground",
                )}
              >
                {conflict ? (
                  <AlertTriangle className="size-3" aria-hidden />
                ) : file.status === "untracked" || file.status === "added" ? (
                  <Plus className="size-3" aria-hidden />
                ) : file.status === "deleted" ? (
                  <Minus className="size-3" aria-hidden />
                ) : null}
                {word}
              </span>
            )}
            {(file.additions > 0 || file.deletions > 0) && (
              <span className="flex items-center gap-1.5 font-mono text-label tabular-nums">
                {file.additions > 0 && <span className="text-ok">+{file.additions}</span>}
                {file.deletions > 0 && <span className="text-bad">−{file.deletions}</span>}
              </span>
            )}
          </span>
          <span data-change-actions className="absolute right-1 hidden items-center gap-0.5 group-hover/file:flex group-focus-within/file:flex">
            {canDiscard && (
              <button
                type="button"
                className={cn(
                  "flex size-6 items-center justify-center rounded-sm transition-colors duration-100 hover:bg-sel",
                  confirmDiscard ? "text-bad" : "text-muted-foreground hover:text-foreground",
                )}
                onClick={(e) => {
                  e.stopPropagation();
                  void discard();
                }}
                aria-label={confirmDiscard ? "Confirm discard" : "Discard changes"}
                title={confirmDiscard ? "Click again to discard" : "Discard changes (Delete)"}
              >
                <Trash2 className="size-3.5" />
              </button>
            )}
            <button
              type="button"
              className="flex size-6 items-center justify-center rounded-sm text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground"
              onClick={(e) => {
                e.stopPropagation();
                void toggleStage();
              }}
              aria-label={staged ? "Unstage" : "Stage"}
              title={staged ? "Unstage (S)" : "Stage (S)"}
            >
              {staged ? <Minus className="size-3.5" /> : <Plus className="size-3.5" />}
            </button>
          </span>
        </div>
      </TooltipTrigger>
      <TooltipContent side="left">
        {file.path}
      </TooltipContent>
    </Tooltip>
  );
}

const BULK_ACTIONS = {
  stage: { label: "Stage all" },
  unstage: { label: "Unstage all" },
} as const;

function FileSection({
  label,
  files,
  staged,
  cwd,
  onRefresh,
  onOpenDiff,
  bulkAction,
  selectedFile,
}: {
  label: string;
  files: GitFileStatus[];
  staged: boolean;
  cwd: string;
  onRefresh: () => void;
  onOpenDiff: (filePath: string, staged: boolean) => void;
  selectedFile: { path: string; staged: boolean } | null;
  bulkAction?: keyof typeof BULK_ACTIONS;
}) {
  if (files.length === 0) return null;
  const bulk = bulkAction ? BULK_ACTIONS[bulkAction] : null;
  const runBulk = async () => {
    if (!bulkAction) return;
    const paths = files.map((f) => f.path);
    try {
      if (bulkAction === "stage") await gitStageFiles(cwd, paths);
      else await gitUnstageFiles(cwd, paths);
      onRefresh();
    } catch (err) {
      toast.failure(bulkAction === "stage" ? "Couldn't stage the files" : "Couldn't unstage the files", err);
    }
  };
  return (
    <div className="pb-2">
      <div className="flex h-7.5 items-center pl-2">
        <Eyebrow className="flex flex-1 items-center gap-1.5">
          <span>{label}</span>
          <span className="tabular-nums">{files.length}</span>
        </Eyebrow>
        {bulk && (
          <button
            type="button"
            className="flex h-6.5 items-center rounded-sm px-2 text-label font-medium text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground"
            onClick={() => void runBulk()}
          >
            {bulk.label}
          </button>
        )}
      </div>
      <div className="flex flex-col gap-px">
        {files.map((file) => (
          <FileRow
            key={`${staged ? "s" : "u"}-${file.path}`}
            file={file}
            staged={staged}
            cwd={cwd}
            onRefresh={onRefresh}
            onOpenDiff={onOpenDiff}
            selected={selectedFile?.path === file.path && selectedFile.staged === staged}
          />
        ))}
      </div>
    </div>
  );
}

function BranchLabel({ info }: { info: GitBranchInfo | null }) {
  if (!info?.branch) return <span className="flex-1" />;
  const ahead = info.ahead ?? 0;
  const behind = info.behind ?? 0;
  return (
    <span
      data-testid="changes-branch"
      className="flex min-w-0 flex-1 items-center gap-1.5 text-label text-muted-foreground"
    >
      <GitBranch className="size-3.5 shrink-0" aria-hidden />
      <span className="truncate font-mono">{info.branch}</span>
      {behind > 0 && (
        <span className="flex shrink-0 items-center gap-0.5 font-mono tabular-nums" title={`${behind} behind`}>
          <ArrowDown className="size-3" aria-label="behind" />
          {behind}
        </span>
      )}
      {ahead > 0 && (
        <span className="flex shrink-0 items-center gap-0.5 font-mono tabular-nums" title={`${ahead} ahead`}>
          <ArrowUp className="size-3" aria-label="ahead" />
          {ahead}
        </span>
      )}
      {!info.has_upstream && (
        <span className="shrink-0 text-subtle-foreground">no remote</span>
      )}
    </span>
  );
}

export function ChangesPanel({
  workspace,
  refreshKey = 0,
  sectionFilter = "all",
  onOpenDiff: onOpenDiffOverride,
  returnFocusPath = null,
  headerActions,
  selectedFile = null,
  renderInlineDiff,
}: Props) {
  const cwd = workspace.worktree_path ?? workspace.cwd;
  const queryClient = useQueryClient();

  const [files, setFiles] = useState<GitFileStatus[]>([]);
  const [loadedCwd, setLoadedCwd] = useState<string | null>(null);
  const loaded = loadedCwd === cwd;
  const listRef = useRef<HTMLDivElement>(null);
  const focusReturned = useRef(false);

  useEffect(() => {
    if (!loaded || !returnFocusPath || focusReturned.current) return;
    focusReturned.current = true;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const rows = listRef.current?.querySelectorAll<HTMLElement>("[data-file-row]") ?? [];
    Array.from(rows)
      .find((row) => row.dataset.path === returnFocusPath)
      ?.focus();
  }, [loaded, returnFocusPath]);
  const [branchInfo, setBranchInfo] = useState<GitBranchInfo | null>(null);
  const [mergeState, setMergeState] = useState<MergeState | null>(null);
  const [busy, setBusy] = useState<"commit" | "push" | "pull" | "sync" | "fetch" | "merge" | "amend" | "undo" | "stash" | "stash-pop" | null>(null);
  const committing = useDelayedPending(busy === "commit");
  const [editing, setEditing] = useState(false);
  const [editedMsg, setEditedMsg] = useState("");
  const [pushAfterCommit, setPushAfterCommit] = useState(false);
  const [justDone, setJustDone] = useState<RemoteAction | null>(null);
  const justDoneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [claudeReady, setClaudeReady] = useState<boolean | null>(null);
  const refreshRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const config = useAppStore((s) => s.appState?.config);
  const homeDir = useHomeDir();
  const aiEnabled = !isRemoteClient() && (config?.ai_commit_message_enabled ?? true);
  const generation = useAiCommitStore((s) => s.getGeneration(workspace.workspace_id));
  const requestGeneration = useAiCommitStore((s) => s.requestGeneration);
  const consumeMessage = useAiCommitStore((s) => s.consumeMessage);
  const clearGeneration = useAiCommitStore((s) => s.clearGeneration);

  const diffSetFile = useDiffStore((s) => s.setFile);
  const diffInitTab = useDiffStore((s) => s.initTab);

  const staged = useMemo(() => files.filter((f) => f.is_staged), [files]);
  const unstaged = useMemo(() => files.filter((f) => f.is_unstaged), [files]);
  const conflicted = useMemo(() => files.filter((f) => f.status === "conflicted"), [files]);
  const isMerging = !!(mergeState?.is_merging || mergeState?.is_rebasing);
  const totalChanges = files.length;

  const showNoGit = showNoGitState(workspace, homeDir);
  const { initialize, initializing } = useInitializeGit(workspace);

  const refresh = useCallback(() => {
    if (!cwd) return;
    Promise.all([
      getGitStatus(cwd).catch(() => [] as GitFileStatus[]),
      getGitBranchInfo(cwd).catch(() => null),
      getMergeState(cwd).catch(() => null as MergeState | null),
    ]).then(([s, info, merge]) => {
      setFiles((prev) => keepIfUnchanged(prev, s));
      setLoadedCwd(cwd);
      if (info) setBranchInfo((prev) => keepIfUnchanged(prev, info));
      setMergeState((prev) => keepIfUnchanged(prev, merge));
    });
  }, [cwd]);

  useEffect(() => {
    refresh();
    refreshRef.current = setInterval(refresh, 10_000);
    return () => {
      if (refreshRef.current) clearInterval(refreshRef.current);
    };
  }, [refresh]);

  useEffect(() => {
    if (refreshKey === 0 || !cwd) return;
    setBusy("fetch");
    gitFetchChanges(cwd)
      .catch(() => {})
      .finally(() => {
        setBusy(null);
        refresh();
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  useEffect(() => {
    if (aiEnabled) {
      checkClaudeAvailable().then(setClaudeReady).catch(() => setClaudeReady(false));
    }
  }, [aiEnabled]);

  const invalidateReviewQueries = useCallback(() => {
    queryClient.invalidateQueries({
      predicate: (q) =>
        q.queryKey[0] === "pr" && q.queryKey[2] === workspace.workspace_id,
    });
  }, [queryClient, workspace.workspace_id]);

  const openDiff = useCallback(
    async (filePath: string, isStaged: boolean) => {
      if (onOpenDiffOverride) {
        onOpenDiffOverride(filePath, isStaged);
        return;
      }
      const existing = workspace.tabs.find((t) => t.kind === "diff");
      if (existing) {
        await activateTab(workspace.workspace_id, existing.tab_id).catch(console.error);
        diffSetFile(existing.tab_id, filePath, isStaged);
        return;
      }
      try {
        const tabId = await createTab(workspace.workspace_id, "diff");
        diffInitTab(tabId, { file: filePath, staged: isStaged });
      } catch (err) {
        console.error("Failed to create diff tab:", err);
      }
    },
    [workspace, diffSetFile, diffInitTab, onOpenDiffOverride],
  );

  const beginCommit = async (andPush: boolean = false) => {
    if (busy) return;
    if (totalChanges === 0) return;
    setPushAfterCommit(andPush);
    if (unstaged.length > 0 && staged.length === 0) {
      try {
        await gitStageFiles(cwd, unstaged.map((f) => f.path));
        refresh();
      } catch (err) {
        toast.failure("Stage failed", err);
        return;
      }
    }
    const { cli, model } = aiTextCliSelection(config, utilitySelectionFromStores());
    const canUseAi = aiEnabled && (cli !== "claude" || claudeReady !== false);
    if (canUseAi) {
      requestGeneration(workspace.workspace_id, cwd, cli, model);
    } else {
      setEditedMsg("");
      setEditing(true);
    }
  };

  const finalizeCommit = async (msg: string) => {
    const trimmed = msg.trim();
    if (!trimmed) return;
    setBusy("commit");
    try {
      await gitCommitChanges(cwd, trimmed);
      clearGeneration(workspace.workspace_id);
      setEditing(false);
      setEditedMsg("");
      if (pushAfterCommit) {
        setBusy("push");
        try {
          await gitPushChanges(cwd, branchInfo ? !branchInfo.has_upstream : false);
        } catch (err) {
          toast.failure("Push after commit failed", err);
        }
        setPushAfterCommit(false);
      }
      refresh();
      invalidateReviewQueries();
    } catch (err) {
      toast.failure("Commit failed", err);
    } finally {
      setBusy(null);
    }
  };

  const flashDone = useCallback((action: RemoteAction) => {
    if (justDoneTimer.current) clearTimeout(justDoneTimer.current);
    setJustDone(action);
    justDoneTimer.current = setTimeout(() => setJustDone(null), DONE_FLASH_MS);
  }, []);

  useEffect(
    () => () => {
      if (justDoneTimer.current) clearTimeout(justDoneTimer.current);
    },
    [],
  );

  const handleAmend = async () => {
    if (busy) return;
    setBusy("amend");
    try {
      const stagedAll = unstaged.length > 0 && staged.length === 0;
      if (stagedAll) {
        await gitStageFiles(cwd, unstaged.map((f) => f.path));
      }
      await gitAmendCommit(cwd, null);
      toast.success(
        stagedAll
          ? `Amended last commit with ${unstaged.length} ${unstaged.length === 1 ? "file" : "files"}`
          : "Amended last commit",
      );
      refresh();
      invalidateReviewQueries();
    } catch (err) {
      toast.failure("Amend failed", err);
    } finally {
      setBusy(null);
    }
  };

  const handleUndoLastCommit = async () => {
    if (busy) return;
    setBusy("undo");
    try {
      await gitUndoLastCommit(cwd);
      toast.success("Undid last commit (changes kept)");
      refresh();
      invalidateReviewQueries();
    } catch (err) {
      toast.failure("Undo failed", err);
    } finally {
      setBusy(null);
    }
  };

  const handleStashPush = async () => {
    if (busy) return;
    setBusy("stash");
    try {
      await gitStashPush(cwd, true);
      toast.success("Stashed changes");
      refresh();
    } catch (err) {
      toast.failure("Stash failed", err);
    } finally {
      setBusy(null);
    }
  };

  const handleStashPop = async () => {
    if (busy) return;
    setBusy("stash-pop");
    try {
      await gitStashPop(cwd);
      toast.success("Popped stash");
      refresh();
    } catch (err) {
      toast.failure("Stash pop failed", err);
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => {
    if (!generation) return;
    if (generation.status === "error") {
      toast.error(generation.error ?? "Generation failed");
      clearGeneration(workspace.workspace_id);
    }
  }, [generation, clearGeneration, workspace.workspace_id]);

  const handlePush = async () => {
    if (busy) return;
    setBusy("push");
    try {
      await gitPushChanges(cwd, branchInfo ? !branchInfo.has_upstream : false);
      refresh();
      invalidateReviewQueries();
      flashDone("push");
    } catch (err) {
      toast.failure("Push failed", err);
    } finally {
      setBusy(null);
    }
  };

  const handlePull = async () => {
    if (busy) return;
    setBusy("pull");
    try {
      await gitPullChanges(cwd);
      refresh();
      invalidateReviewQueries();
      flashDone("pull");
    } catch (err) {
      toast.failure("Pull failed", err);
    } finally {
      setBusy(null);
    }
  };

  const handleSync = async () => {
    if (busy) return;
    setBusy("sync");
    try {
      await gitPullChanges(cwd);
      await gitPushChanges(cwd, false);
      refresh();
      invalidateReviewQueries();
      flashDone("sync");
    } catch (err) {
      toast.failure("Sync failed", err);
    } finally {
      setBusy(null);
    }
  };

  const handleFetch = async () => {
    if (busy) return;
    setBusy("fetch");
    try {
      await gitFetchChanges(cwd);
      refresh();
    } catch (err) {
      toast.failure("Fetch failed", err);
    } finally {
      setBusy(null);
    }
  };

  const handleAbortMerge = async () => {
    if (busy) return;
    setBusy("merge");
    try {
      await abortMerge(cwd);
      refresh();
    } catch (err) {
      toast.failure("Abort failed", err);
    } finally {
      setBusy(null);
    }
  };

  const handleContinueMerge = async () => {
    if (busy) return;
    setBusy("merge");
    try {
      await continueMerge(cwd, "Merge commit");
      refresh();
      invalidateReviewQueries();
    } catch (err) {
      toast.failure("Continue failed", err);
    } finally {
      setBusy(null);
    }
  };

  const generatedMsg = generation?.status === "done" ? generation.message ?? "" : "";
  const isGenerating = generation?.status === "generating";
  const showPreview = !!generatedMsg && !editing;
  const showEditor = editing;
  const [messageTitle, ...messageRest] = generatedMsg.split("\n");
  const messageBody = messageRest.join("\n").trim();

  const changedPaths = useMemo(() => new Set(files.map((f) => f.path)), [files]);
  const selectedRowVisible = useMemo(() => {
    if (!selectedFile) return false;
    const shows = (section: ChangesSectionFilter) =>
      sectionFilter === "all" || sectionFilter === section;
    return files.some(
      (f) =>
        f.path === selectedFile.path &&
        (selectedFile.staged
          ? shows("staged") && f.is_staged
          : f.status === "conflicted"
            ? shows("conflicts")
            : shows("unstaged") && f.is_unstaged),
    );
  }, [files, selectedFile, sectionFilter]);
  const inlineDiff =
    renderInlineDiff && selectedFile && selectedRowVisible
      ? renderInlineDiff(() => {
          const rows = listRef.current?.querySelectorAll<HTMLElement>("[data-file-row]") ?? [];
          Array.from(rows)
            .find((row) => row.dataset.path === selectedFile.path)
            ?.focus();
        })
      : null;

  const summary = headerActions !== undefined && (
    <div
      data-testid="changes-summary"
      className="flex h-10 shrink-0 items-center gap-2 pr-2.5 pl-4.5"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {loaded && !showNoGit && (
          totalChanges === 0 ? (
            <span className="flex items-center gap-2 text-body font-semibold text-foreground">
              <Check className="size-3.5 text-ok" aria-hidden />
              Working tree clean
            </span>
          ) : (
            <>
              <span className="truncate text-body font-semibold text-foreground">
                {changedPaths.size} {changedPaths.size === 1 ? "file" : "files"} changed
              </span>
              {(workspace.git_additions > 0 || workspace.git_deletions > 0) && (
                <span className="flex shrink-0 items-center gap-1.5 font-mono text-label tabular-nums">
                  {workspace.git_additions > 0 && (
                    <span className="text-ok">+{workspace.git_additions.toLocaleString()}</span>
                  )}
                  {workspace.git_deletions > 0 && (
                    <span className="text-bad">−{workspace.git_deletions.toLocaleString()}</span>
                  )}
                </span>
              )}
            </>
          )
        )}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">{headerActions}</div>
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {summary}

      {isMerging && (
        <div
          role="status"
          className="mx-2.5 mb-1.5 flex items-center gap-2.5 rounded-md bg-needs-you-soft py-2 pr-1.5 pl-3"
        >
          <StatusSymbol status="needs-you" labelled={false} />
          <div className="min-w-0 flex-1">
            <p className="text-body-sm font-semibold text-foreground">Merge in progress</p>
            {conflicted.length > 0 && (
              <p className="text-label text-muted-foreground">
                {conflicted.length} conflict{conflicted.length === 1 ? "" : "s"} to resolve
              </p>
            )}
          </div>
          {isRemoteClient() ? (
            <p className="max-w-[50%] text-label text-muted-foreground">Finish or abort the merge on the desktop.</p>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              onClick={handleAbortMerge}
              disabled={busy !== null}
            >
              Abort
            </Button>
          )}
          {!isRemoteClient() && conflicted.length === 0 && (
            <Button
              size="sm"
              onClick={handleContinueMerge}
              disabled={busy !== null}
            >
              Continue
            </Button>
          )}
        </div>
      )}

      <div
        className={cn(
          "thin-scrollbar min-h-0 overflow-y-auto px-2.5",
          inlineDiff ? "max-h-[45%] shrink-0" : "flex-1",
        )}
      >
        {!loaded && !showNoGit ? (
          <div
            data-testid="changes-loading"
            aria-busy="true"
            aria-label="Loading changes"
            className="flex flex-col px-2 pt-1"
          >
            {["w-3/4", "w-1/2", "w-2/3"].map((width) => (
              <div key={width} className="flex h-7.5 items-center">
                <Skeleton className={cn("h-2.5 rounded-sm", width)} />
              </div>
            ))}
          </div>
        ) : totalChanges === 0 ? (
          showNoGit ? (
            <div className="flex flex-col items-center justify-center gap-3 px-4 py-12 text-center">
              <p className="text-body-sm text-muted-foreground">
                Not a git repository — changes can&apos;t be tracked
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  await initialize();
                  refresh();
                }}
                disabled={initializing}
              >
                {initializing ? "Initializing…" : "Initialize Git"}
              </Button>
            </div>
          ) : headerActions !== undefined ? null : (
            <div className="flex items-center justify-center gap-2 py-12 text-body-sm text-muted-foreground">
              <Check className="size-3.5 text-ok" aria-hidden />
              Working tree clean
            </div>
          )
        ) : (
          <div ref={listRef} data-changes-list className="motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150">
            {(sectionFilter === "all" || sectionFilter === "staged") && (
              <FileSection
                label="Staged"
                files={staged}
                staged
                cwd={cwd}
                onRefresh={refresh}
                onOpenDiff={openDiff}
                bulkAction="unstage"
                selectedFile={selectedFile}
              />
            )}
            {(sectionFilter === "all" || sectionFilter === "unstaged") && (
              <FileSection
                label="Changed"
                files={unstaged.filter((f) => f.status !== "conflicted")}
                staged={false}
                cwd={cwd}
                onRefresh={refresh}
                onOpenDiff={openDiff}
                bulkAction="stage"
                selectedFile={selectedFile}
              />
            )}
            {(sectionFilter === "all" || sectionFilter === "conflicts") && (
              <FileSection
                label="Conflicts"
                files={conflicted}
                staged={false}
                cwd={cwd}
                onRefresh={refresh}
                onOpenDiff={openDiff}
                selectedFile={selectedFile}
              />
            )}
          </div>
        )}
      </div>

      {inlineDiff && (
        <div
          data-testid="changes-inline-diff"
          className="mx-2.5 mt-1 flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg bg-popover"
        >
          {inlineDiff}
        </div>
      )}

      {!showNoGit && (
      <div data-changes-footer className="flex shrink-0 flex-col gap-2 px-2.5 pt-2 pb-2.5">
        {showPreview && (
          <div data-testid="commit-message-preview" className="flex flex-col gap-1.5 rounded-lg bg-popover px-3.5 pt-3 pb-2.5">
            <span className="flex items-center gap-1.5 text-caption font-medium text-subtle-foreground">
              <Sparkles className="size-3" aria-hidden />
              Suggested message
            </span>
            <div className="select-text">
              <p className="text-body font-semibold break-words text-foreground">{messageTitle}</p>
              {messageBody && (
                <p className="mt-0.5 text-label whitespace-pre-wrap break-words text-muted-foreground">
                  {messageBody}
                </p>
              )}
            </div>
            <div className="mt-1 flex items-center gap-1">
              <BranchLabel info={branchInfo} />
              <Button
                size="sm"
                variant="ghost"
                onClick={() => clearGeneration(workspace.workspace_id)}
                disabled={busy !== null}
                aria-label="Discard message"
              >
                Discard
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  const msg = consumeMessage(workspace.workspace_id) ?? generatedMsg;
                  setEditedMsg(msg);
                  setEditing(true);
                }}
                disabled={busy !== null}
              >
                Edit
              </Button>
              <Button
                size="sm"
                onClick={() => finalizeCommit(generatedMsg)}
                disabled={busy !== null}
              >
                {committing ? <Spinner immediate className="size-3" /> : "Commit"}
              </Button>
            </div>
          </div>
        )}

        {showEditor && (
          <div className="flex flex-col gap-2">
            <Textarea
              autoFocus
              aria-label="Commit message"
              data-mobile-unsaved={!!editedMsg.trim() || undefined}
              value={editedMsg}
              onChange={(e) => setEditedMsg(e.target.value)}
              placeholder="Commit message"
              className="min-h-20 resize-none text-body-sm"
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  finalizeCommit(editedMsg);
                }
              }}
            />
            <div className="flex items-center gap-1">
              <BranchLabel info={branchInfo} />
              <Kbd className="mr-1.5">Ctrl+Enter</Kbd>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => { setEditing(false); setEditedMsg(""); }}
                disabled={busy !== null}
                aria-label="Cancel"
              >
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={() => finalizeCommit(editedMsg)}
                disabled={!editedMsg.trim() || busy !== null}
              >
                {committing ? <Spinner immediate className="size-3" /> : "Commit"}
              </Button>
            </div>
          </div>
        )}

        {!showPreview && !showEditor && (
          <div className="flex items-center gap-2 pl-2">
            <BranchLabel info={branchInfo} />
            <SmartCommitButton
              loading={!loaded}
              hasChanges={totalChanges > 0}
              staged={staged.length}
              isGenerating={isGenerating ?? false}
              isMerging={isMerging}
              busy={busy}
              justDone={justDone}
              onCommit={() => beginCommit(false)}
              onCommitAndPush={() => beginCommit(true)}
              onAmend={handleAmend}
              onUndoLastCommit={handleUndoLastCommit}
              onStashPush={handleStashPush}
              onStashPop={handleStashPop}
              onPush={handlePush}
              onPull={handlePull}
              onSync={handleSync}
              onFetch={handleFetch}
              ahead={branchInfo?.ahead ?? 0}
              behind={branchInfo?.behind ?? 0}
            />
          </div>
        )}
      </div>
      )}
    </div>
  );
}

type RemoteAction = "push" | "pull" | "sync";

const DONE_FLASH_MS = 1200;

const IN_FLIGHT_LABEL: Partial<Record<string, string>> = {
  push: "Pushing…",
  pull: "Pulling…",
  sync: "Syncing…",
  fetch: "Fetching…",
  amend: "Amending…",
  undo: "Undoing…",
  stash: "Stashing…",
  "stash-pop": "Popping…",
};

const DONE_LABEL: Record<RemoteAction, string> = {
  push: "Pushed",
  pull: "Pulled",
  sync: "Synced",
};

export function SmartCommitButton({
  loading,
  hasChanges,
  staged,
  isGenerating,
  isMerging,
  busy,
  justDone,
  onCommit,
  onCommitAndPush,
  onAmend,
  onUndoLastCommit,
  onStashPush,
  onStashPop,
  onPush,
  onPull,
  onSync,
  onFetch,
  ahead,
  behind,
}: {
  loading: boolean;
  hasChanges: boolean;
  staged: number;
  isGenerating: boolean;
  isMerging: boolean;
  busy: string | null;
  justDone: RemoteAction | null;
  onCommit: () => void;
  onCommitAndPush: () => void;
  onAmend: () => void;
  onUndoLastCommit: () => void;
  onStashPush: () => void;
  onStashPop: () => void;
  onPush: () => void;
  onPull: () => void;
  onSync: () => void;
  onFetch: () => void;
  ahead: number;
  behind: number;
}) {
  const remote = isRemoteClient();
  const primary = (() => {
    if (loading) {
      return {
        label: "Checking changes…",
        icon: <Spinner className="size-3" aria-hidden />,
        action: () => {},
        disabled: true,
      };
    }
    if (isMerging) return null;
    if (hasChanges) {
      return {
        label: isGenerating ? "Writing message…" : staged > 0 ? `Commit ${staged}` : "Commit",
        icon: isGenerating ? <Spinner className="size-3" aria-hidden /> : remote ? <Pencil className="size-3" /> : <Sparkles className="size-3" />,
        action: onCommit,
        disabled: isGenerating || busy !== null,
      };
    }
    if (ahead > 0 && behind > 0) {
      return { label: "Sync", icon: <ArrowUpDown className="size-3" />, action: onSync, disabled: busy !== null };
    }
    if (ahead > 0) {
      return { label: `Push ${ahead}`, icon: <ArrowUp className="size-3" />, action: onPush, disabled: busy !== null };
    }
    if (behind > 0) {
      return { label: `Pull ${behind}`, icon: <ArrowDown className="size-3" />, action: onPull, disabled: busy !== null };
    }
    return { label: "Fetch", icon: <Download className="size-3" />, action: onFetch, disabled: busy !== null, idle: true };
  })();
  const mobile = useMobileLayout();
  const variant = mobile && primary && "idle" in primary ? "secondary" : "default";

  const inFlight = busy ? IN_FLIGHT_LABEL[busy] : undefined;
  const display = !primary
    ? null
    : inFlight
      ? { label: inFlight, icon: <Spinner className="size-3" aria-hidden /> }
      : justDone && !hasChanges
        ? {
            label: DONE_LABEL[justDone],
            icon: (
              <Check className="size-3 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150" />
            ),
          }
        : primary;

  if (!primary || !display) {
    return (
      <div className="text-label text-subtle-foreground">
        Resolve or abort the merge above.
      </div>
    );
  }

  return (
    <div className="flex shrink-0 items-stretch gap-px">
      <Button
        size="sm"
        variant={variant}
        className="rounded-r-none"
        onClick={primary.action}
        disabled={primary.disabled}
        aria-busy={inFlight ? true : undefined}
      >
        {display.icon}
        {display.label}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="icon-sm"
            variant={variant}
            className="rounded-l-none"
            aria-label="More actions"
            disabled={loading || busy !== null}
          >
            <ChevronDown className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[220px]">
          {hasChanges && (
            <DropdownMenuGroup>
              <DropdownMenuLabel className={MENU_SECTION_LABEL}>Commit</DropdownMenuLabel>
              <DropdownMenuItem className={MENU_ROW} onClick={onCommit} disabled={isGenerating}>
                {remote ? <Pencil /> : <Sparkles />}
                {remote ? "Commit" : "Commit (AI message)"}
              </DropdownMenuItem>
              <DropdownMenuItem className={MENU_ROW} onClick={onCommitAndPush} disabled={isGenerating}>
                <Send />
                Commit & Push
              </DropdownMenuItem>
              {!remote && (
                <DropdownMenuItem className={MENU_ROW} onClick={onAmend}>
                  <Pencil />
                  {staged > 0 ? "Amend last commit" : "Amend with all changes"}
                </DropdownMenuItem>
              )}
            </DropdownMenuGroup>
          )}
          <DropdownMenuGroup className={hasChanges ? "mt-1.5" : undefined}>
            <DropdownMenuLabel className={MENU_SECTION_LABEL}>Remote</DropdownMenuLabel>
            <DropdownMenuItem className={MENU_ROW} onClick={onPush}>
              <ArrowUp />
              Push {ahead > 0 && <span className={cn(MENU_ROW_META, "tabular-nums")}>{ahead}</span>}
            </DropdownMenuItem>
            <DropdownMenuItem className={MENU_ROW} onClick={onPull}>
              <ArrowDown />
              Pull {behind > 0 && <span className={cn(MENU_ROW_META, "tabular-nums")}>{behind}</span>}
            </DropdownMenuItem>
            <DropdownMenuItem className={MENU_ROW} onClick={onSync}>
              <ArrowUpDown />
              Sync
            </DropdownMenuItem>
            <DropdownMenuItem className={MENU_ROW} onClick={onFetch}>
              <Download />
              Fetch
            </DropdownMenuItem>
          </DropdownMenuGroup>
          {!remote && (
            <DropdownMenuGroup className="mt-1.5">
              <DropdownMenuLabel className={MENU_SECTION_LABEL}>Stash</DropdownMenuLabel>
              <DropdownMenuItem className={MENU_ROW} onClick={onStashPush} disabled={!hasChanges}>
                <Archive />
                Stash changes
              </DropdownMenuItem>
              <DropdownMenuItem className={MENU_ROW} onClick={onStashPop}>
                <ArchiveRestore />
                Pop stash
              </DropdownMenuItem>
            </DropdownMenuGroup>
          )}
          {!remote && (
            <DropdownMenuGroup className="mt-1.5">
              <DropdownMenuLabel className={MENU_SECTION_LABEL}>Last commit</DropdownMenuLabel>
              <DropdownMenuItem className={MENU_ROW} onClick={onUndoLastCommit}>
                <Undo2 />
                Undo last commit
              </DropdownMenuItem>
            </DropdownMenuGroup>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
