import React from "react";
import { DisabledFeaturePlaceholder } from "@/components/layout/disabled-feature-placeholder";
import { Button } from "@/components/ui/button";
import { ShortcutTooltip } from "@/components/ui/tooltip";
import { PresetIcon } from "@/components/icons/preset-icon";
import { cn } from "@/lib/utils";
import { splitPane, activatePane, resizeSplit, swapPanes } from "@/tauri/commands";
import { requestClosePane } from "@/lib/close-guard";
import { SplitSquareHorizontal, SplitSquareVertical, X } from "lucide-react";
import type { PaneNodeSnapshot, PaneStatus } from "@/tauri/types";
import {
  useAppStore,
  useHomeDir,
  useWorkspaceCwdForSession,
} from "@/stores/app-store";
import { useTerminalCwd } from "@/stores/terminal-cwd-store";
import { formatCwdHint } from "@/lib/terminal-cwd";
import { resizeKeyAction } from "@/lib/resize-keys";
import { useFeatureFlags } from "@/stores/feature-flags";
import { StatusIndicator } from "@/components/ui/status-indicator";
import { TerminalBackgroundBrowserIndicator } from "@/components/browser/background-browser-indicator";
import { LazyBoundary, lazyPane } from "@/components/ui/lazy-boundary";
import { containsPane } from "@/lib/pane-navigation";
import { reportFailure } from "@/lib/toast";

const TerminalPane = lazyPane("terminal", () =>
  import("@/components/terminal/TerminalPane").then((module) => module.TerminalPane),
);
const BrowserPane = React.lazy(() =>
  import("@/components/browser/BrowserPane").then((module) => ({
    default: module.BrowserPane,
  })),
);
const AgentChatPane = lazyPane("agent chat", () =>
  import("@/components/chat/AgentChatPane").then((module) => module.AgentChatPane),
);
const AgentChatPaneHeader = React.lazy(() =>
  import("@/components/chat/AgentChatPaneHeader").then((module) => ({
    default: module.AgentChatPaneHeader,
  })),
);

const PRESET_TITLE_TO_ICON: Record<string, string> = {
  "Claude Code": "claude",
  "Codex": "codex",
  "OpenCode": "opencode",
  "Gemini": "gemini",
  "Antigravity": "antigravity",
  "Copilot": "copilot",
  "Cursor Agent": "cursor-agent",
  "Amp": "amp",
  "Grok": "grok",
  "Droid": "factory",
  "Mastracode": "mastracode",
  "Shell": "terminal",
};

interface Props {
  node: PaneNodeSnapshot;
  activePaneId: string;
  visible: boolean;
  workspaceId?: string;
  /** True only for the top-level pane of a surface (not split children).
   *  In GUI chrome a sole-root agent_chat pane drops its header — session
   *  history + close live on the title-bar tab instead. A sole-root terminal
   *  keeps only useful cwd/status context plus pane actions; split children
   *  retain their local title because it identifies the pane. */
  isSurfaceRoot?: boolean;
  zoomedPaneId?: string;
}

function normalizeChildSizes(raw: number[], count: number): number[] {
  const sizes = raw.length === count ? [...raw] : Array(count).fill(1 / count);
  const total = sizes.reduce((s, v) => s + v, 0) || 1;
  return sizes.map((v) => v / total);
}

function startResize(
  e: React.PointerEvent,
  node: PaneNodeSnapshot & { kind: "split" },
  index: number,
) {
  e.preventDefault();
  e.stopPropagation();

  document.body.classList.remove("pane-resizing");

  const container = (e.target as HTMLElement).closest("[data-split-container]");
  if (!container) return;

  const rect = container.getBoundingClientRect();
  const sizes = normalizeChildSizes(node.child_sizes, node.children.length);
  const handle = e.currentTarget as HTMLElement;
  handle.dataset.dragging = "true";
  document.body.classList.add("pane-resizing");
  let lastSizes: number[] | null = null;

  const onMove = (ev: PointerEvent) => {
    const axisSize = node.direction === "horizontal" ? rect.width : rect.height;
    if (axisSize === 0) return;
    const pos =
      node.direction === "horizontal"
        ? ev.clientX - rect.left
        : ev.clientY - rect.top;

    let cumBefore = 0;
    for (let i = 0; i < index; i++) cumBefore += sizes[i];
    const pair = sizes[index] + sizes[index + 1];

    const fraction = pos / axisSize - cumBefore;
    const first = Math.max(0.05, Math.min(fraction, pair - 0.05));
    const second = Math.max(0.05, pair - first);
    const next = [...sizes];
    next[index] = first;
    next[index + 1] = second;
    lastSizes = next;

    const template = next.map((s) => `${Math.max(s, 0.05)}fr`).join(" ");
    const el = container as HTMLElement;
    if (node.direction === "horizontal") {
      el.style.gridTemplateColumns = template;
    } else {
      el.style.gridTemplateRows = template;
    }
  };

  const onUp = () => {
    handle.dataset.dragging = "false";
    document.body.classList.remove("pane-resizing");
    if (lastSizes) {
      resizeSplit(node.pane_id, lastSizes).catch(console.error);
    }
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

const MIN_SPLIT_FRACTION = 0.05;

function SplitResizeHandle({
  node,
  index,
}: {
  node: PaneNodeSnapshot & { kind: "split" };
  index: number;
}) {
  const sizes = normalizeChildSizes(node.child_sizes, node.children.length);
  const columns = node.direction === "horizontal";
  const orientation = columns ? "vertical" : "horizontal";

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const action = resizeKeyAction(e, orientation);
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    const container = e.currentTarget.closest<HTMLElement>(
      "[data-split-container]",
    );
    if (!container) return;
    const template = columns
      ? container.style.gridTemplateColumns
      : container.style.gridTemplateRows;
    const parsed = template.split(" ").map((v) => Number.parseFloat(v));
    const current =
      parsed.length === sizes.length && parsed.every(Number.isFinite)
        ? normalizeChildSizes(parsed, parsed.length)
        : sizes;
    const pair = current[index] + current[index + 1];
    const rect = container.getBoundingClientRect();
    const axisSize = columns ? rect.width : rect.height;
    const target =
      action.kind === "min"
        ? 0
        : action.kind === "max"
          ? pair
          : axisSize > 0
            ? current[index] + action.px / axisSize
            : current[index];
    const first = Math.max(
      MIN_SPLIT_FRACTION,
      Math.min(pair - MIN_SPLIT_FRACTION, target),
    );
    const next = [...current];
    next[index] = first;
    next[index + 1] = pair - first;
    const nextTemplate = next.map((s) => `${s}fr`).join(" ");
    if (columns) container.style.gridTemplateColumns = nextTemplate;
    else container.style.gridTemplateRows = nextTemplate;
    resizeSplit(node.pane_id, next).catch(console.error);
  };

  let before = 0;
  for (let i = 0; i <= index; i++) before += sizes[i];

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={orientation}
      aria-label="Resize split"
      aria-valuenow={Math.round(before * 100)}
      aria-valuemin={0}
      aria-valuemax={100}
      data-testid="split-resize-handle"
      className={cn(
        "group/split absolute z-20 outline-none",
        columns
          ? "top-1 bottom-1 -right-[6.5px] w-3 cursor-col-resize"
          : "left-1 right-1 -bottom-[6.5px] h-3 cursor-row-resize",
      )}
      onPointerDown={(e) => startResize(e, node, index)}
      onKeyDown={handleKeyDown}
      onDoubleClick={() =>
        resizeSplit(
          node.pane_id,
          node.children.map(() => 1 / node.children.length),
        ).catch(console.error)
      }
    >
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute rounded-full bg-transparent transition-colors duration-100",
          "group-hover/split:bg-line-strong group-focus-visible/split:bg-ring group-data-[dragging=true]/split:bg-muted-foreground",
          columns
            ? "-inset-y-1 left-1/2 w-0.75 -translate-x-1/2"
            : "-inset-x-1 top-1/2 h-0.75 -translate-y-1/2",
        )}
      />
    </div>
  );
}

function handleDragStart(
  e: React.PointerEvent,
  sourcePaneId: string,
) {
  if (e.button !== 0) return;
  if ((e.target as HTMLElement).closest("button")) return;

  const startX = e.clientX;
  const startY = e.clientY;
  let dragging = false;
  let highlighted: HTMLElement | null = null;
  let targetPaneId: string | null = null;

  const clearHighlight = () => {
    if (highlighted) {
      highlighted.querySelector(".pane-drop-overlay")?.remove();
      highlighted = null;
    }
    targetPaneId = null;
  };

  const showOverlay = (target: HTMLElement) => {
    const overlay = document.createElement("div");
    overlay.className = "pane-drop-overlay";
    overlay.innerHTML = "<span>Drop to swap</span>";
    target.appendChild(overlay);
  };

  const findDropTarget = (cx: number, cy: number): HTMLElement | null => {
    const shells = document.querySelectorAll<HTMLElement>("[data-pane-drop-id]");
    let best: HTMLElement | null = null;
    let smallestArea = Infinity;

    for (const shell of shells) {
      const id = shell.dataset.paneDropId;
      if (!id || id === sourcePaneId) continue;
      const r = shell.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) continue;
      const area = r.width * r.height;
      if (area < smallestArea) {
        smallestArea = area;
        best = shell;
      }
    }
    return best;
  };

  const onMove = (ev: PointerEvent) => {
    if (!dragging) {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (dx * dx + dy * dy < 64) return;
      dragging = true;
      document.body.style.cursor = "grabbing";
    }

    clearHighlight();
    const target = findDropTarget(ev.clientX, ev.clientY);
    if (target) {
      showOverlay(target);
      highlighted = target;
      targetPaneId = target.dataset.paneDropId ?? null;
    }
  };

  const onUp = () => {
    document.body.style.cursor = "";
    if (dragging && targetPaneId) {
      swapPanes(sourcePaneId, targetPaneId).catch(console.error);
    }
    clearHighlight();
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onUp);
}

function PaneHeaderActions({
  active,
  onSplit,
  onClose,
  leading,
  testAttr,
}: {
  active: boolean;
  onSplit: (direction: "horizontal" | "vertical") => void;
  onClose: () => void;
  leading?: React.ReactNode;
  testAttr?: "terminal";
}) {
  return (
    <div
      className={cn(
        "ml-auto flex shrink-0 items-center gap-0.5 transition-opacity duration-150",
        active ? "opacity-100" : "opacity-0 group-hover/pane:opacity-100 focus-within:opacity-100",
      )}
      data-terminal-pane-actions={testAttr === "terminal" ? true : undefined}
    >
      {leading}
      <ShortcutTooltip label="Split right" shortcut="splitPaneRight">
        <Button variant="ghost" size="icon-xs" className="text-muted-foreground hover:text-foreground" onClick={() => onSplit("horizontal")} aria-label="Split right">
          <SplitSquareHorizontal />
        </Button>
      </ShortcutTooltip>
      <ShortcutTooltip label="Split down" shortcut="splitPaneDown">
        <Button variant="ghost" size="icon-xs" className="text-muted-foreground hover:text-foreground" onClick={() => onSplit("vertical")} aria-label="Split down">
          <SplitSquareVertical />
        </Button>
      </ShortcutTooltip>
      <ShortcutTooltip label="Close pane" shortcut="closePane">
        <Button variant="ghost" size="icon-xs" className="text-muted-foreground hover:bg-bad-soft hover:text-bad" onClick={onClose} aria-label="Close pane">
          <X />
        </Button>
      </ShortcutTooltip>
    </div>
  );
}

function PaneNodeImpl({
  node,
  activePaneId,
  visible,
  workspaceId,
  isSurfaceRoot = false,
  zoomedPaneId,
}: Props) {
  const paneStatus: PaneStatus | undefined = useAppStore(
    (s) => s.appState?.pane_statuses[node.pane_id],
  );
  const enableAgentChat = useFeatureFlags((s) => s.enableAgentChat);

  const terminalSessionId = node.kind === "terminal" ? node.session_id : "";
  const sessionCwd = useTerminalCwd(terminalSessionId);
  const workspaceCwd = useWorkspaceCwdForSession(terminalSessionId);
  const homeDir = useHomeDir();
  const cwdHint = React.useMemo(
    () => formatCwdHint(sessionCwd, workspaceCwd, homeDir),
    [sessionCwd, workspaceCwd, homeDir],
  );

  if (node.kind === "split") {
    const sizes = normalizeChildSizes(node.child_sizes, node.children.length);
    const zoomedChild = zoomedPaneId
      ? node.children.findIndex((c) => containsPane(c, zoomedPaneId))
      : -1;
    const zoomed = zoomedChild >= 0;
    const template = zoomed
      ? "1fr"
      : sizes.map((s) => `${Math.max(s, 0.05)}fr`).join(" ");
    const gridStyle: React.CSSProperties =
      node.direction === "horizontal"
        ? { display: "grid", gridTemplateColumns: template, gap: zoomed ? 0 : "1px", height: "100%", width: "100%" }
        : { display: "grid", gridTemplateRows: template, gap: zoomed ? 0 : "1px", height: "100%", width: "100%" };

    return (
      <div style={gridStyle} className="bg-line" data-split-container data-split-pane-id={node.pane_id}>
        {node.children.map((child, i) => (
          <div key={child.pane_id} className={cn("relative min-w-0 min-h-0", zoomed && i !== zoomedChild && "hidden")}>
            <div data-split-cell-clip className="size-full min-w-0 min-h-0 overflow-hidden">
              <PaneNode
                node={child}
                activePaneId={activePaneId}
                visible={visible && (!zoomed || i === zoomedChild)}
                workspaceId={workspaceId}
                zoomedPaneId={zoomed ? zoomedPaneId : undefined}
              />
            </div>
            {!zoomed && i < node.children.length - 1 && (
              <SplitResizeHandle node={node} index={i} />
            )}
          </div>
        ))}
      </div>
    );
  }

  const isActive = node.pane_id === activePaneId;
  const paneShell = cn(
    "group/pane flex h-full w-full flex-col min-w-0 min-h-0 overflow-hidden border bg-background transition-[border-color] duration-150",
    isSurfaceRoot || !isActive ? "border-transparent" : "border-muted-foreground/40",
  );
  const headerInk = isActive || isSurfaceRoot ? "text-foreground" : "text-subtle-foreground";

  const handleActivate = () => {
    if (!isActive) activatePane(node.pane_id).catch(console.error);
  };

  const handleSplit = (direction: "horizontal" | "vertical") => {
    splitPane(node.pane_id, direction).catch(reportFailure("Couldn't split the pane"));
  };

  const handleClose = () => {
    void requestClosePane(node.pane_id);
  };

  if (node.kind === "terminal") {
    const showTerminalTitle = !isSurfaceRoot;
    const showTerminalStatus = paneStatus && paneStatus !== "idle";
    const showTerminalContext = showTerminalTitle || cwdHint || showTerminalStatus;

    return (
      <div
        className={paneShell}
        data-pane-drop-id={node.pane_id}
        data-pane-title={node.title}
        onPointerDown={handleActivate}
      >
        <header
          className="relative flex h-8 shrink-0 items-center gap-2 pl-3 pr-1.5 text-label cursor-grab active:cursor-grabbing"
          data-terminal-pane-chrome
          onPointerDown={(e) => handleDragStart(e, node.pane_id)}
        >
          {showTerminalContext && (
            <span
              className="flex min-w-0 items-center gap-2"
              data-terminal-pane-context
            >
              {showTerminalTitle && PRESET_TITLE_TO_ICON[node.title] && (
                <PresetIcon
                  icon={PRESET_TITLE_TO_ICON[node.title]}
                  className={cn("size-3.5 shrink-0", headerInk)}
                />
              )}
              {showTerminalTitle && (
                <span className={cn("shrink-0", headerInk, isActive && "font-medium")}>
                  {node.title}
                </span>
              )}
              {cwdHint && (
                <span
                  className="min-w-0 truncate font-mono text-caption text-subtle-foreground"
                  title={cwdHint.full}
                  data-pane-cwd={cwdHint.full}
                >
                  {cwdHint.label}
                </span>
              )}
              {showTerminalStatus && (
                <StatusIndicator status={paneStatus} showLabel size="sm" className="shrink-0" />
              )}
            </span>
          )}
          <PaneHeaderActions
            active={isActive}
            onSplit={handleSplit}
            onClose={handleClose}
            leading={<TerminalBackgroundBrowserIndicator active={isActive} />}
            testAttr="terminal"
          />
        </header>
        <div className="flex-1 min-h-0 overflow-hidden">
          <TerminalPane
            sessionId={node.session_id}
            paneId={node.pane_id}
            focused={isActive}
            visible={visible}
            title={node.title}
          />
        </div>
      </div>
    );
  }

  if (node.kind === "agent_chat") {
    if (!enableAgentChat) {
      return (
        <div
          className={paneShell}
          data-pane-drop-id={node.pane_id}
          onPointerDown={handleActivate}
        >
          <DisabledFeaturePlaceholder feature="Agent Chat" />
        </div>
      );
    }
    const hideChatHeader = enableAgentChat && isSurfaceRoot;
    return (
      <div
        className={paneShell}
        data-pane-drop-id={node.pane_id}
        onPointerDown={handleActivate}
      >
        {!hideChatHeader && (
          <LazyBoundary label="chat header" className="h-7 min-h-7">
            <AgentChatPaneHeader
              pane={node}
              isActive={isActive}
              onPointerDown={(e) => handleDragStart(e, node.pane_id)}
            />
          </LazyBoundary>
        )}
        <div className="flex-1 min-h-0 overflow-hidden">
          {/*
            `key={node.pane_id}` is REQUIRED for per-pane isolation.
            Without it, React reconciles the existing `AgentChatPane`
            Fiber across pane swaps (e.g. switching tabs in a workspace
            with multiple chat panes, or a Chat-Agent preset click that
            opens a new tab): the JSX shape is the same so the prior
            pane's `useState<threadId>` value survives onto the new
            pane, the mount effect's `if (threadId) { ensureThread;
            return; }` early-exit fires, and the new pane subscribes to
            the previous pane's Zustand slice — so both panes render
            the same chat. Keying by pane_id forces a clean unmount/
            remount and matches CLI panes' per-session_id isolation.
          */}
          <AgentChatPane key={node.pane_id} pane={node} active={visible && isActive} />
        </div>
      </div>
    );
  }

  if (node.kind === "browser") {
    return (
      <div
        className={paneShell}
        data-pane-drop-id={node.pane_id}
        onPointerDown={handleActivate}
      >
        <header
          className="flex h-8 shrink-0 items-center gap-2 pl-3 pr-1.5 text-label cursor-grab active:cursor-grabbing"
          data-browser-pane-chrome
          onPointerDown={(e) => handleDragStart(e, node.pane_id)}
        >
          <span className={cn("min-w-0 flex-1 truncate", headerInk, isActive && "font-medium")}>
            {node.title}
          </span>
          <PaneHeaderActions
            active={isActive}
            onSplit={handleSplit}
            onClose={handleClose}
          />
        </header>
        <div className="flex-1 min-h-0 overflow-hidden">
          <LazyBoundary label="browser" className="h-full">
            <BrowserPane
              browserId={node.browser_id}
              focused={isActive}
              visible={visible}
              traceWorkspaceId={workspaceId}
            />
          </LazyBoundary>
        </div>
      </div>
    );
  }

  return null;
}

export const PaneNode = React.memo(PaneNodeImpl);
PaneNode.displayName = "PaneNode";
