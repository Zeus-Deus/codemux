import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
} from "lucide-react";
import { getGitDiff, getGitStatus, getBaseBranchDiff, getBaseBranchFileDiff } from "@/tauri/commands";
import { useDiffStore } from "@/stores/diff-store";
import { parseDiff } from "@/lib/diff-parser";
import { keepIfUnchanged } from "@/lib/poll-equality";
import { Button } from "@/components/ui/button";
import { DiffToolbar } from "./DiffToolbar";
import { DiffUnifiedView, type DiffViewHandle } from "./DiffUnifiedView";
import { DiffSplitView } from "./DiffSplitView";
import type { DiffLine } from "@/lib/diff-parser";
import type { WorkspaceSnapshot, GitFileStatus } from "@/tauri/types";
import { markPaneReady } from "@/lib/perf/interaction-trace";
import { cn } from "@/lib/utils";

interface Props {
  tabId: string;
  workspace: WorkspaceSnapshot;
  embedded?: boolean;
  wrap?: boolean;
  onBack?: () => void;
  headerActions?: React.ReactNode;
  hidePath?: boolean;
}

interface LoadedDiff {
  source: string;
  path: string;
  raw: string;
  lines: DiffLine[];
  truncated: boolean;
}

const POLL_MS = 5000;

function splitPath(path: string): { dir: string; name: string } {
  const i = path.lastIndexOf("/");
  return i >= 0
    ? { dir: path.slice(0, i + 1), name: path.slice(i + 1) }
    : { dir: "", name: path };
}

export function DiffPane({
  tabId,
  workspace,
  embedded = false,
  wrap = false,
  onBack,
  headerActions,
  hidePath = false,
}: Props) {
  const cwd = workspace.worktree_path ?? workspace.cwd;
  const tab = useDiffStore((s) => s.getTab(tabId));
  const initTab = useDiffStore((s) => s.initTab);
  const setFile = useDiffStore((s) => s.setFile);
  const setFileIndex = useDiffStore((s) => s.setFileIndex);

  const [diff, setDiff] = useState<LoadedDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const [updatedTick, setUpdatedTick] = useState(0);
  const [pollTick, setPollTick] = useState(0);
  const [files, setFiles] = useState<GitFileStatus[]>([]);
  const [baseFiles, setBaseFiles] = useState<GitFileStatus[]>([]);
  const viewRef = useRef<DiffViewHandle>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const prevDiffRef = useRef<LoadedDiff | null>(null);
  const lastReadRef = useRef<string | null>(null);

  useEffect(() => {
    if (!tab) initTab(tabId);
  }, [tab, tabId, initTab]);

  useEffect(() => {
    if (!embedded) return;
    const active = document.activeElement;
    if (!active || active === document.body) {
      rootRef.current?.focus({ preventScroll: true });
    }
  }, [embedded]);

  useEffect(() => {
    const fetchFiles = () => {
      getGitStatus(cwd)
        .then((next) => setFiles((prev) => keepIfUnchanged(prev, next)))
        .catch(console.error);
    };
    const poll = () => {
      if (document.visibilityState === "hidden") return;
      fetchFiles();
      setPollTick((n) => n + 1);
    };
    fetchFiles();
    const interval = setInterval(poll, POLL_MS);
    document.addEventListener("visibilitychange", poll);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [cwd]);

  useEffect(() => {
    if (tab?.section !== "against_base" || !tab?.baseBranch) {
      setBaseFiles([]);
      return;
    }
    getBaseBranchDiff(cwd, tab.baseBranch)
      .then((result) => setBaseFiles(result.files))
      .catch(() => setBaseFiles([]));
  }, [cwd, tab?.section, tab?.baseBranch]);

  const filteredFiles = useMemo(() => {
    if (!tab) return files;
    switch (tab.section) {
      case "staged":
        return files.filter((f) => f.is_staged);
      case "unstaged":
        return files.filter((f) => f.is_unstaged);
      case "against_base":
        return baseFiles;
      default:
        return files;
    }
  }, [files, baseFiles, tab?.section]);

  const againstBase = tab?.section === "against_base" && !!tab?.baseBranch;
  const source = tab?.filePath
    ? `${cwd}\0${tab.filePath}\0${againstBase ? `base:${tab.baseBranch}` : tab.staged ? "staged" : "unstaged"}`
    : null;

  const inFlightRef = useRef<{ readKey: string; cancelled: boolean } | null>(null);
  const cancelInFlight = () => {
    if (inFlightRef.current) inFlightRef.current.cancelled = true;
    inFlightRef.current = null;
  };
  useEffect(() => cancelInFlight, []);

  useEffect(() => {
    if (!tab?.filePath || !source) {
      cancelInFlight();
      lastReadRef.current = null;
      setDiff(null);
      setError(null);
      if (tab) markPaneReady("diff", { target: workspace.workspace_id });
      return;
    }
    const path = tab.filePath;
    const readKey = `${source}\0${retryKey}`;
    if (inFlightRef.current?.readKey === readKey) return;
    cancelInFlight();
    const read = { readKey, cancelled: false };
    inFlightRef.current = read;
    const quiet = lastReadRef.current === readKey;
    if (!quiet) {
      setLoading(true);
      setError(null);
    }
    const fetchDiff =
      againstBase && tab.baseBranch
        ? getBaseBranchFileDiff(cwd, tab.baseBranch, path)
        : getGitDiff(cwd, path, tab.staged);
    fetchDiff
      .then(({ diff: raw, truncated }) => {
        if (read.cancelled) return;
        setError(null);
        setDiff((prev) =>
          prev?.source === source && prev.raw === raw && prev.truncated === truncated
            ? prev
            : { source, path, raw, lines: parseDiff(raw), truncated },
        );
      })
      .catch((err: unknown) => {
        if (!read.cancelled && !quiet) setError(String(err));
      })
      .finally(() => {
        if (read.cancelled) return;
        inFlightRef.current = null;
        lastReadRef.current = readKey;
        setLoading(false);
        if (!quiet) markPaneReady("diff", { target: workspace.workspace_id });
      });
  }, [source, workspace.workspace_id, retryKey, pollTick]);

  useEffect(() => {
    const prev = prevDiffRef.current;
    prevDiffRef.current = diff;
    if (prev && diff && prev !== diff && prev.source === diff.source) {
      setUpdatedTick((n) => n + 1);
    }
  }, [diff]);

  useEffect(() => {
    if (updatedTick === 0) return;
    const timer = setTimeout(() => setUpdatedTick(0), 1500);
    return () => clearTimeout(timer);
  }, [updatedTick]);

  useEffect(() => {
    if (!tab?.filePath) return;
    const idx = filteredFiles.findIndex((f) => f.path === tab.filePath);
    if (idx >= 0 && idx !== tab.fileIndex) {
      setFileIndex(tabId, idx);
    }
  }, [tab?.filePath, filteredFiles, tabId, setFileIndex, tab?.fileIndex]);

  const handlePrevFile = useCallback(() => {
    if (!tab || filteredFiles.length === 0) return;
    const newIdx = !tab.filePath
      ? filteredFiles.length - 1
      : (tab.fileIndex - 1 + filteredFiles.length) % filteredFiles.length;
    const file = filteredFiles[newIdx];
    const staged = tab.section === "staged" ? true : tab.section === "unstaged" ? false : file.is_staged;
    setFile(tabId, file.path, staged);
    setFileIndex(tabId, newIdx);
  }, [tab, filteredFiles, tabId, setFile, setFileIndex]);

  const handleNextFile = useCallback(() => {
    if (!tab || filteredFiles.length === 0) return;
    const newIdx = !tab.filePath ? 0 : (tab.fileIndex + 1) % filteredFiles.length;
    const file = filteredFiles[newIdx];
    const staged = tab.section === "staged" ? true : tab.section === "unstaged" ? false : file.is_staged;
    setFile(tabId, file.path, staged);
    setFileIndex(tabId, newIdx);
  }, [tab, filteredFiles, tabId, setFile, setFileIndex]);

  const handlePrevHunk = useCallback(() => {
    viewRef.current?.scrollToHunk(-1);
  }, []);

  const handleNextHunk = useCallback(() => {
    viewRef.current?.scrollToHunk(1);
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement;
      if (target.closest("input, textarea, select, [contenteditable='true']")) return;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const action =
        key === "j"
          ? e.shiftKey
            ? handleNextFile
            : handleNextHunk
          : key === "k"
            ? e.shiftKey
              ? handlePrevFile
              : handlePrevHunk
            : key === "]"
              ? handleNextHunk
              : key === "["
                ? handlePrevHunk
                : key === "Escape"
                  ? onBack
                  : undefined;
      if (!action) return;
      e.preventDefault();
      e.stopPropagation();
      action();
    },
    [handleNextHunk, handlePrevHunk, handleNextFile, handlePrevFile, onBack],
  );

  if (!tab) return null;

  const toolbar = !embedded && (
    <DiffToolbar
      tabId={tabId}
      workspaceId={workspace.workspace_id}
      tabs={workspace.tabs}
      tab={tab}
      fileCount={filteredFiles.length}
      fileIndex={tab.fileIndex}
      onPrevHunk={handlePrevHunk}
      onNextHunk={handleNextHunk}
      onPrevFile={handlePrevFile}
      onNextFile={handleNextFile}
    />
  );

  const root = (children: React.ReactNode) => (
    <div
      ref={rootRef}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      data-testid="diff-pane"
      className={cn(
        "flex h-full w-full flex-col overflow-hidden outline-none",
        embedded ? "bg-transparent" : "bg-background",
      )}
    >
      {toolbar}
      {children}
    </div>
  );

  if (!tab.filePath) {
    return root(
      <div className="flex flex-1 flex-col items-center justify-center gap-1 text-center">
        <p className="text-body-sm font-medium text-foreground">Select a file to view changes</p>
        {filteredFiles.length > 0 && (
          <p className="text-caption text-subtle-foreground">
            {filteredFiles.length} file{filteredFiles.length !== 1 ? "s" : ""}{" "}
            with changes
          </p>
        )}
      </div>,
    );
  }

  const current = diff?.source === source;
  const entry = filteredFiles.find((f) => f.path === tab.filePath);
  const { dir, name } = splitPath(tab.filePath);
  const fileCount = filteredFiles.length;

  let body: React.ReactNode;
  if (error) {
    body = (
      <div
        role="alert"
        className="flex flex-1 flex-col items-center justify-center gap-2.5 px-4 text-center"
      >
        <p className="text-body-sm text-muted-foreground">Couldn&apos;t read the diff — {error}</p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => setRetryKey((n) => n + 1)}
          disabled={loading}
        >
          Retry
        </Button>
      </div>
    );
  } else if (!diff) {
    body = (
      <div className="flex flex-1 items-center justify-center">
        <p className="text-body-sm text-subtle-foreground">Loading diff…</p>
      </div>
    );
  } else if (current && diff.lines.length === 0 && !diff.truncated) {
    body = (
      <div className="flex flex-1 flex-col items-center justify-center">
        <p className="text-body-sm text-subtle-foreground">No changes in this file</p>
      </div>
    );
  } else {
    body = (
      <div
        key={diff.source}
        className={cn(
          "flex min-h-0 flex-1 flex-col transition-opacity duration-150 motion-safe:animate-in motion-safe:fade-in-0",
          !current && "opacity-50",
        )}
      >
        {diff.truncated && (
          <p
            data-testid="diff-truncated"
            className="shrink-0 px-3 py-1 text-caption text-subtle-foreground"
          >
            Diff too large — showing the first {diff.lines.length.toLocaleString()}{" "}
            {diff.lines.length === 1 ? "line" : "lines"}
          </p>
        )}
        {tab.layout === "split" ? (
          <DiffSplitView ref={viewRef} lines={diff.lines} />
        ) : (
          <DiffUnifiedView ref={viewRef} lines={diff.lines} wrap={wrap} />
        )}
      </div>
    );
  }

  return root(
    <>
      {embedded && (
        <div
          data-testid="diff-file-header"
          className="flex h-8 shrink-0 items-center gap-0.5 pr-1.5 pl-3"
        >
          <span
            className={cn("flex min-w-0 flex-1 font-mono text-label", hidePath && "sr-only")}
            title={tab.filePath}
          >
            <span dir="rtl" className="truncate text-subtle-foreground">
              <span dir="ltr">{dir}</span>
            </span>
            <span className="shrink-0 text-foreground">{name}</span>
          </span>
          {hidePath && <span className="flex-1" />}
          {entry && (entry.additions > 0 || entry.deletions > 0) && (
            <span className="mr-1 flex shrink-0 gap-1 font-mono text-label tabular-nums">
              {entry.additions > 0 && <span className="text-ok">+{entry.additions}</span>}
              {entry.deletions > 0 && <span className="text-bad">−{entry.deletions}</span>}
            </span>
          )}
          <Button
            size="icon-xs"
            variant="ghost"
            onClick={handlePrevHunk}
            aria-label="Previous change"
            title="Previous change (k)"
          >
            <ChevronUp className="size-3.5" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            onClick={handleNextHunk}
            aria-label="Next change"
            title="Next change (j)"
          >
            <ChevronDown className="size-3.5" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            onClick={handlePrevFile}
            disabled={fileCount <= 1}
            aria-label="Previous file"
            title="Previous file (Shift+K)"
          >
            <ChevronLeft className="size-3.5" />
          </Button>
          <span
            data-testid="diff-file-position"
            className="min-w-7 text-center text-caption tabular-nums text-subtle-foreground"
          >
            {entry ? `${tab.fileIndex + 1}/${fileCount}` : `–/${fileCount}`}
          </span>
          <Button
            size="icon-xs"
            variant="ghost"
            onClick={handleNextFile}
            disabled={fileCount <= 1}
            aria-label="Next file"
            title="Next file (Shift+J)"
          >
            <ChevronRight className="size-3.5" />
          </Button>
          {headerActions}
        </div>
      )}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {loading && diff && (
          <div
            data-testid="diff-loading-bar"
            className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 bg-muted-foreground motion-safe:animate-pulse"
          />
        )}
        <span
          role="status"
          data-testid="diff-updated"
          className="pointer-events-none absolute top-1.5 right-3 z-10"
        >
          {updatedTick > 0 && !error && (
            <span
              key={updatedTick}
              className="block rounded-sm bg-sel px-1.5 text-caption text-muted-foreground motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150"
            >
              Updated
            </span>
          )}
        </span>
        {body}
      </div>
    </>,
  );
}
