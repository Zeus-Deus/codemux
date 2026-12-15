import { memo, useState, useEffect, useCallback, useMemo, useRef, useId, type KeyboardEvent } from "react";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { ScrollArea } from "@/components/ui/scroll-area";
import { ChevronRight, Folder } from "lucide-react";
import { FileTypeIcon } from "@/components/icons/file-type-icon";
import { listDirectory } from "@/tauri/commands";
import { openEditorTab } from "@/lib/open-editor-tab";
import { cn } from "@/lib/utils";
import { Empty, EmptyDescription } from "@/components/ui/empty";
import { useSyncedSettingsStore, selectShowHiddenFiles } from "@/stores/synced-settings-store";
import type { WorkspaceSnapshot, FileEntry } from "@/tauri/types";
import { Spinner } from "@/components/ui/spinner";

const ROW_PAD_LEFT = 8;
const INDENT = 14;

function indentOf(depth: number, mobile: boolean): string {
  const offset = `${ROW_PAD_LEFT + depth * INDENT}px`;
  return mobile ? `min(${offset}, 40%)` : offset;
}

function itemId(treeId: string, path: string): string {
  return `${treeId}-${encodeURIComponent(path)}`;
}

interface VisibleNode {
  entry: FileEntry;
  ancestors: string[];
}

interface Props {
  workspace: WorkspaceSnapshot;
  onOpenFile?: (filePath: string) => void;
  refreshKey?: number;
  selectedPath?: string | null;
}

const TreeNode = memo(function TreeNode({
  entry,
  depth,
  mobile,
  expandedDirs,
  dirContents,
  loadingDirs,
  selectedPath,
  treeId,
  activePath,
  onFocusItem,
  onToggleDir,
  onClickFile,
}: {
  entry: FileEntry;
  depth: number;
  mobile: boolean;
  expandedDirs: Set<string>;
  dirContents: Map<string, FileEntry[]>;
  loadingDirs: Set<string>;
  selectedPath: string | null;
  treeId: string;
  activePath: string | null;
  onFocusItem: (path: string) => void;
  onToggleDir: (path: string) => void;
  onClickFile: (path: string) => void;
}) {
  const isExpanded = expandedDirs.has(entry.path);
  const isLoading = loadingDirs.has(entry.path);
  const children = dirContents.get(entry.path);
  const selected = selectedPath === entry.path;

  const row =
    "flex h-7 w-full items-center gap-2 rounded-sm pr-2 text-left text-body-sm transition-colors duration-100";
  const activate = () => {
    onFocusItem(entry.path);
    if (entry.is_dir) onToggleDir(entry.path);
    else onClickFile(entry.path);
  };

  return (
    <div
      role="treeitem"
      id={itemId(treeId, entry.path)}
      aria-label={entry.name}
      aria-expanded={entry.is_dir ? isExpanded : undefined}
      aria-selected={entry.is_dir ? undefined : selected}
      aria-busy={entry.is_dir && isLoading ? true : undefined}
      onClick={(event) => {
        if (event.target === event.currentTarget) activate();
      }}
    >
      <div
        data-testid={entry.is_dir ? undefined : "file-tree-row"}
        data-selected={!entry.is_dir && selected ? "true" : undefined}
        className={cn(
          row,
          selected
            ? "bg-sel font-semibold text-foreground"
            : entry.is_gitignored
              ? "text-subtle-foreground hover:bg-sel"
              : "text-foreground hover:bg-sel",
          activePath === entry.path && "group-focus-visible/files:ring-2 group-focus-visible/files:ring-inset group-focus-visible/files:ring-ring/60",
        )}
        style={{ paddingLeft: indentOf(depth, mobile) }}
        onClick={activate}
      >
        {entry.is_dir ? (
          <>
            <ChevronRight
              className={cn(
                "size-3 shrink-0 text-subtle-foreground transition-transform duration-150",
                isExpanded && "rotate-90",
              )}
            />
            <Folder className="size-3.5 shrink-0 text-subtle-foreground" />
            <span className="truncate">{entry.name}</span>
            {isLoading && (
              <Spinner className="ml-auto size-3 shrink-0 text-subtle-foreground" />
            )}
          </>
        ) : (
          <>
            <span className="w-3 shrink-0" />
            <FileTypeIcon filename={entry.name} className="size-3.5 shrink-0" />
            <span className="truncate">{entry.name}</span>
          </>
        )}
      </div>
      {entry.is_dir && isExpanded && (
        <div role="group">
          {children?.map((child) => (
            <TreeNode
              key={child.path}
              entry={child}
              depth={depth + 1}
              mobile={mobile}
              expandedDirs={expandedDirs}
              dirContents={dirContents}
              loadingDirs={loadingDirs}
              selectedPath={selectedPath}
              treeId={treeId}
              activePath={activePath}
              onFocusItem={onFocusItem}
              onToggleDir={onToggleDir}
              onClickFile={onClickFile}
            />
          ))}
          {children?.length === 0 && (
            <p
              className="py-0.5 text-caption italic text-subtle-foreground"
              style={{ paddingLeft: indentOf(depth + 1, mobile) }}
            >
              empty
            </p>
          )}
        </div>
      )}
    </div>
  );
});

export function FileTreePanel({
  workspace,
  onOpenFile,
  refreshKey = 0,
  selectedPath = null,
}: Props) {
  const mobile = useMobileLayout();
  const cwd = workspace.worktree_path ?? workspace.cwd;
  const showHidden = useSyncedSettingsStore(selectShowHiddenFiles);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set());
  const [dirContents, setDirContents] = useState<Map<string, FileEntry[]>>(new Map());
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(new Set());
  const [rootEntries, setRootEntries] = useState<FileEntry[]>([]);
  const rootCwd = useRef(cwd);
  const loadGeneration = useRef(0);
  const pendingDirs = useRef(new Set<string>());
  const treeId = useId();
  const treeRef = useRef<HTMLDivElement>(null);
  const pointerFocus = useRef(false);
  const revealFrame = useRef<number | null>(null);
  const [focusTrail, setFocusTrail] = useState<string[]>([]);
  const visibleNodes = useMemo(() => {
    const nodes: VisibleNode[] = [];
    function visit(entries: FileEntry[], ancestors: string[]) {
      for (const entry of entries) {
        nodes.push({ entry, ancestors });
        if (entry.is_dir && expandedDirs.has(entry.path)) {
          visit(dirContents.get(entry.path) ?? [], [...ancestors, entry.path]);
        }
      }
    }
    visit(rootEntries, []);
    return nodes;
  }, [rootEntries, expandedDirs, dirContents]);
  const activeNode = useMemo(() => {
    for (let i = focusTrail.length - 1; i >= 0; i--) {
      const node = visibleNodes.find(({ entry }) => entry.path === focusTrail[i]);
      if (node) return node;
    }
    return visibleNodes.find(({ entry }) => entry.path === selectedPath) ?? visibleNodes[0];
  }, [focusTrail, visibleNodes, selectedPath]);
  const activePath = activeNode?.entry.path ?? null;
  const activeId = activePath === null ? undefined : itemId(treeId, activePath);
  useEffect(() => {
    if ((focusTrail[focusTrail.length - 1] ?? null) !== activePath) {
      setFocusTrail(activeNode ? [...activeNode.ancestors, activeNode.entry.path] : []);
    }
  }, [activeNode, activePath, focusTrail]);
  const scrollActiveIntoView = useCallback(() => {
    const tree = treeRef.current;
    const id = tree?.getAttribute("aria-activedescendant");
    if (id && !pointerFocus.current && document.activeElement === tree) {
      document.getElementById(id)?.firstElementChild?.scrollIntoView({ block: "nearest" });
    }
  }, []);
  useEffect(scrollActiveIntoView, [scrollActiveIntoView, activeId, visibleNodes]);
  const scheduleReveal = useCallback(() => {
    if (revealFrame.current !== null) cancelAnimationFrame(revealFrame.current);
    revealFrame.current = requestAnimationFrame(() => {
      revealFrame.current = null;
      scrollActiveIntoView();
    });
  }, [scrollActiveIntoView]);
  useEffect(() => {
    const finishPointer = () => {
      if (!pointerFocus.current) return;
      pointerFocus.current = false;
      scheduleReveal();
    };
    document.addEventListener("pointerup", finishPointer, true);
    document.addEventListener("pointercancel", finishPointer, true);
    return () => {
      document.removeEventListener("pointerup", finishPointer, true);
      document.removeEventListener("pointercancel", finishPointer, true);
      if (revealFrame.current !== null) cancelAnimationFrame(revealFrame.current);
    };
  }, [scheduleReveal]);
  const focusItem = useCallback((path: string) => {
    const node = visibleNodes.find(({ entry }) => entry.path === path);
    if (node) setFocusTrail([...node.ancestors, path]);
    pointerFocus.current = true;
    treeRef.current?.focus({ preventScroll: true });
    pointerFocus.current = false;
    scheduleReveal();
  }, [visibleNodes, scheduleReveal]);
  useEffect(() => {
    const generation = ++loadGeneration.current;
    pendingDirs.current.clear();
    setDirContents(new Map());
    setExpandedDirs(new Set());
    setLoadingDirs(new Set());
    if (rootCwd.current !== cwd) {
      rootCwd.current = cwd;
      setRootEntries([]);
    }
    if (cwd) {
      listDirectory(cwd, showHidden)
        .then((entries) => {
          if (loadGeneration.current === generation) setRootEntries(entries);
        })
        .catch(() => {
          if (loadGeneration.current === generation) setRootEntries([]);
        });
    }
    return () => { loadGeneration.current++; };
  }, [cwd, showHidden, refreshKey]);

  const toggleDir = useCallback(
    async (path: string) => {
      const next = new Set(expandedDirs);
      if (next.has(path)) {
        next.delete(path);
        setExpandedDirs(next);
        return;
      }

      next.add(path);
      setExpandedDirs(next);

      if (!dirContents.has(path) && !pendingDirs.current.has(path)) {
        const generation = loadGeneration.current;
        pendingDirs.current.add(path);
        setLoadingDirs((prev) => new Set(prev).add(path));
        try {
          const entries = await listDirectory(path, showHidden);
          if (loadGeneration.current === generation) {
            setDirContents((prev) => new Map(prev).set(path, entries));
          }
        } catch {
          if (loadGeneration.current === generation) {
            setDirContents((prev) => new Map(prev).set(path, []));
          }
        } finally {
          if (loadGeneration.current === generation) {
            pendingDirs.current.delete(path);
            setLoadingDirs((prev) => {
              const n = new Set(prev);
              n.delete(path);
              return n;
            });
          }
        }
      }
    },
    [expandedDirs, dirContents, showHidden],
  );

  const clickFile = useCallback(
    (path: string) => {
      if (onOpenFile) {
        onOpenFile(path);
        return;
      }
      openEditorTab(workspace.workspace_id, workspace.tabs, path).catch(console.error);
    },
    [onOpenFile, workspace.workspace_id, workspace.tabs],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    if (!activeNode) return;
    const index = visibleNodes.indexOf(activeNode);
    let target: VisibleNode | undefined;
    switch (event.key) {
      case "ArrowDown": target = visibleNodes[index + 1]; break;
      case "ArrowUp": target = visibleNodes[index - 1]; break;
      case "Home": target = visibleNodes[0]; break;
      case "End": target = visibleNodes[visibleNodes.length - 1]; break;
      case "ArrowRight":
        if (activeNode.entry.is_dir) {
          if (!expandedDirs.has(activeNode.entry.path)) void toggleDir(activeNode.entry.path);
          else if (dirContents.get(activeNode.entry.path)?.length) {
            target = visibleNodes[index + 1];
          }
        }
        break;
      case "ArrowLeft":
        if (activeNode.entry.is_dir && expandedDirs.has(activeNode.entry.path)) {
          void toggleDir(activeNode.entry.path);
        } else {
          const parentPath = activeNode.ancestors[activeNode.ancestors.length - 1];
          target = visibleNodes.find(({ entry }) => entry.path === parentPath);
        }
        break;
      case "Enter":
      case " ":
        if (!event.repeat) {
          if (activeNode.entry.is_dir) void toggleDir(activeNode.entry.path);
          else clickFile(activeNode.entry.path);
        }
        break;
      default: return;
    }
    pointerFocus.current = false;
    event.preventDefault();
    event.stopPropagation();
    if (target) setFocusTrail([...target.ancestors, target.entry.path]);
    if (!target || target.entry.path === activePath) scrollActiveIntoView();
  };

  // The folder label, hidden-files toggle and Refresh that used to sit in
  // this panel's own 28px header now live in the deck's tab row — one row
  // of chrome for every pane instead of one header per panel.
  return (
    <div className="flex h-full flex-col">
      <ScrollArea className="flex-1">
        <div
          ref={treeRef}
          role="tree"
          aria-label="Files"
          aria-activedescendant={activeId}
          tabIndex={0}
          className="group/files px-2.5 pb-2 outline-none"
          onKeyDown={handleKeyDown}
          onPointerDownCapture={() => { pointerFocus.current = true; }}
          onFocus={scrollActiveIntoView}
          onBlur={() => { pointerFocus.current = false; }}
        >
          {rootEntries.map((entry) => (
            <TreeNode
              key={entry.path}
              entry={entry}
              depth={0}
              mobile={mobile}
              expandedDirs={expandedDirs}
              dirContents={dirContents}
              loadingDirs={loadingDirs}
              selectedPath={selectedPath}
              treeId={treeId}
              activePath={activePath}
              onFocusItem={focusItem}
              onToggleDir={toggleDir}
              onClickFile={clickFile}
            />
          ))}
          {rootEntries.length === 0 && (
            <Empty>
              <EmptyDescription>No files</EmptyDescription>
            </Empty>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
