import {
  lazy,
  useCallback,
  useRef,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";
import {
  clampRightPanelWidth,
  maxRightPanelWidth,
  resolveRightPanelWidth,
  RIGHT_PANEL_MIN_WIDTH,
  RIGHT_PANEL_WIDTH_UI_KEY,
} from "@/lib/right-panel-width";
import { resizeKeyAction } from "@/lib/resize-keys";
import { useActiveWorkspace, useAppStore } from "@/stores/app-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useFeatureFlags } from "@/stores/feature-flags";
import { useUIStore } from "@/stores/ui-store";
import { dbGetUiState, dbSetUiState } from "@/tauri/commands";
import { TabBar } from "./tab-bar";
import { PresetBar } from "./preset-bar";
import { PaneContainer } from "./pane-container";
import { DETAILS_CARD_RESERVE_REM } from "./workspace-details/workspace-details-panel";
import { WorkspaceTranscriptCache } from "@/components/chat/workspace-transcript-cache";
import { TranscriptTopInsetContext } from "@/components/chat/transcript-top-inset";
import { TITLEBAR_BAND_HEIGHT } from "@/lib/titlebar-geometry";
import { useWorkspaceWorkflow } from "@/components/workflow/use-workspace-workflow";
import { useActiveChatTasks } from "@/hooks/use-active-chat-tasks";
import { cn } from "@/lib/utils";
import { LazyBoundary } from "@/components/ui/lazy-boundary";
import { markOpenInteraction } from "@/lib/perf/interaction-trace";

const RightPanel = lazy(() =>
  import("./right-panel").then((module) => ({ default: module.RightPanel })),
);
const DiffPane = lazy(() =>
  import("@/components/diff/DiffPane").then((module) => ({ default: module.DiffPane })),
);
const DraftChatSurface = lazy(() =>
  import("@/components/chat/DraftChatSurface").then((module) => ({
    default: module.DraftChatSurface,
  })),
);
const EditorPane = lazy(() =>
  import("@/components/editor/EditorPane").then((module) => ({ default: module.EditorPane })),
);
const ProjectOnboarding = lazy(() =>
  import("@/components/overlays/project-onboarding").then((module) => ({
    default: module.ProjectOnboarding,
  })),
);

/**
 * The seam between the workspace and the right panel, and the handle that
 * resizes it.
 *
 * It is the only line at that edge: the panel draws no left border of its
 * own, so there is one 1px seam instead of a border plus a separate
 * invisible handle beside it. The grab area is 8px wide but deliberately
 * lopsided: 2px over the workspace and 5px over the panel, so it doesn't
 * steal the transcript scrollbar that sits against the seam. The titlebar's
 * drag layer stops short of it (`RIGHT_PANEL_RESIZER_REACH`), so the seam
 * also resizes from the top 40px.
 */
function RightPanelResizer({
  width,
  rowWidth,
}: {
  /** The panel's rendered width. */
  width: number;
  /** The shared content row's measured width, 0 until measured. */
  rowWidth: number;
}) {
  const setRightPanelWidth = useUIStore((s) => s.setRightPanelWidth);
  const resetRightPanelWidth = useUIStore((s) => s.resetRightPanelWidth);
  const handleRef = useRef<HTMLDivElement>(null);
  const rafId = useRef(0);

  const startResize = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const handle = handleRef.current;
      if (handle) handle.dataset.dragging = "true";

      // Find the right panel element (next sibling of the handle)
      const panelEl = handle?.nextElementSibling as HTMLElement | null;
      let lastWidth = 0;

      // The row the panel shares with the workspace content. Measured once
      // per drag: the clamp is relative to this, not to `window.innerWidth`,
      // because the separately-resizable left sidebar sits outside it.
      const rowRect = handle?.parentElement?.getBoundingClientRect();
      const rowWidth = rowRect?.width ?? window.innerWidth;
      const rowRight = rowRect?.right ?? window.innerWidth;

      // Keep the resize cursor and suppress text selection for the whole
      // drag, even when the pointer runs ahead of the 8px handle.
      const body = document.body;
      const prevCursor = body.style.cursor;
      const prevUserSelect = body.style.userSelect;
      body.style.cursor = "col-resize";
      body.style.userSelect = "none";

      const onMove = (ev: PointerEvent) => {
        const width = clampRightPanelWidth(rowRight - ev.clientX, rowWidth);
        lastWidth = width;
        // Update DOM directly — no React re-render during drag
        cancelAnimationFrame(rafId.current);
        rafId.current = requestAnimationFrame(() => {
          if (panelEl) {
            panelEl.style.width = `${width}px`;
          }
        });
      };

      const onUp = () => {
        if (handle) handle.dataset.dragging = "false";
        cancelAnimationFrame(rafId.current);
        body.style.cursor = prevCursor;
        body.style.userSelect = prevUserSelect;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        // Commit to React state + persist to SQLite (single re-render)
        if (lastWidth > 0) {
          setRightPanelWidth(lastWidth);
          dbSetUiState(RIGHT_PANEL_WIDTH_UI_KEY, String(lastWidth)).catch(console.error);
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [setRightPanelWidth],
  );

  const commitWidth = (next: number) => {
    const clamped = clampRightPanelWidth(next, rowWidth);
    setRightPanelWidth(clamped);
    dbSetUiState(RIGHT_PANEL_WIDTH_UI_KEY, String(clamped)).catch(console.error);
  };

  // The panel sits right of the seam, so moving the seam left grows it.
  const handleKeyDown = (e: React.KeyboardEvent) => {
    const action = resizeKeyAction(e, "vertical");
    if (!action) return;
    e.preventDefault();
    commitWidth(
      action.kind === "min"
        ? RIGHT_PANEL_MIN_WIDTH
        : action.kind === "max"
          ? maxRightPanelWidth(rowWidth)
          : width - action.px,
    );
  };

  return (
    <div
      ref={handleRef}
      data-testid="right-panel-resizer"
      className="group relative z-10 w-px shrink-0 bg-line outline-none"
      onPointerDown={startResize}
      onKeyDown={handleKeyDown}
      onDoubleClick={() => {
        // Back to the window-relative default, as if never dragged. Clearing
        // the saved width keeps a restart from bringing the old one back.
        resetRightPanelWidth();
        dbSetUiState(RIGHT_PANEL_WIDTH_UI_KEY, "").catch(console.error);
      }}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label="Resize right panel"
      aria-valuenow={Math.round(width)}
      aria-valuemin={RIGHT_PANEL_MIN_WIDTH}
      aria-valuemax={Math.round(maxRightPanelWidth(rowWidth))}
    >
      <div
        aria-hidden
        data-testid="right-panel-resizer-hit"
        className="absolute inset-y-0 -left-0.5 w-2 cursor-col-resize"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute inset-y-0 left-1/2 w-0.75 -translate-x-1/2 bg-transparent transition-colors duration-100 group-hover:bg-line-strong group-focus-visible:bg-ring group-data-[dragging=true]:bg-muted-foreground"
      />
    </div>
  );
}

/**
 * Width of the row the workspace content and the right panel share.
 *
 * The panel's maximum is a fraction of this, so it has to be measured
 * rather than assumed: the left sidebar is its own resizable region outside
 * this row, and reading `window.innerWidth` instead would let a wide
 * sidebar and a wide panel between them squeeze the content to nothing.
 *
 * A callback ref, not an effect on a ref object: `WorkspaceMain` returns
 * early (onboarding, no workspace, a chat draft) before the row exists, and
 * a mount-time effect never saw the row that rendered later — the width
 * stayed 0 and the panel was never clamped to the window.
 */
function useContentRowWidth(): [number, (el: HTMLDivElement | null) => void] {
  const [width, setWidth] = useState(0);
  const observerRef = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: HTMLDivElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!el || typeof ResizeObserver === "undefined") return;
    setWidth(el.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width;
      if (typeof next === "number") setWidth(next);
    });
    observer.observe(el);
    observerRef.current = observer;
  }, []);
  return [width, ref];
}

export function WorkspaceMain({ mobile = false }: { mobile?: boolean } = {}) {
  const [contentRowWidth, contentRowRef] = useContentRowWidth();
  const storedRightPanelWidth = useUIStore((s) => s.rightPanelWidth);
  const rightPanelMaximized = useUIStore((s) => s.rightPanelMaximized);
  const detailsCardPinned = useUIStore(
    (s) =>
      s.workspaceDetailsHosted &&
      s.workspaceDetailsMode === "pinned" &&
      s.workspaceDetailsOpen,
  );
  // Publish the measurement, not a conclusion drawn from it: the title bar
  // needs the panel's rendered edge and the expand toggle needs its maximum,
  // and both fall out of this one number.
  useEffect(() => {
    useUIStore.getState().setRightPanelRowWidth(contentRowWidth);
  }, [contentRowWidth]);

  // Load persisted right panel width from SQLite on mount
  useEffect(() => {
    dbGetUiState(RIGHT_PANEL_WIDTH_UI_KEY).then((val) => {
      if (val) useUIStore.getState().setRightPanelWidth(Number(val));
    }).catch(() => {});
  }, []);

  const activeWorkspace = useActiveWorkspace();
  const onboardingProjectDir = useUIStore((s) => s.onboardingProjectDir);
  const setOnboardingProjectDir = useUIStore((s) => s.setOnboardingProjectDir);
  const rightPanelTabRaw = useUIStore((s) =>
    activeWorkspace
      ? s.rightPanelTabs[activeWorkspace.workspace_id] ?? null
      : null,
  );
  // Stale-tab guard: a workspace can persist "orchestration" as its last
  // right-panel tab (e.g. the workflow run finished and its thread was
  // closed) with no run left to show. Coerce the RENDERED tab back to
  // Files without touching the persisted store value — a pure fallback,
  // not a `setRightPanelTab` call, so there's nothing to loop on.
  // `pending_approval` runs don't surface the tab either (the in-thread
  // approval card owns that state), so they coerce away too — keep this
  // predicate in sync with RightPanel's tab gate.
  const { run: activeWorkflowRun } = useWorkspaceWorkflow(activeWorkspace);
  const showableWorkflowRun =
    activeWorkflowRun != null && activeWorkflowRun.status !== "pending_approval";
  const { tasks: activeChatTasks } = useActiveChatTasks(activeWorkspace);
  const hasActiveChatTasks = (activeChatTasks?.tasks.length ?? 0) > 0;
  const rightPanelTab =
    rightPanelTabRaw === "orchestration" && !showableWorkflowRun
      ? "files"
      : !mobile && rightPanelTabRaw === "tasks" && !hasActiveChatTasks
        ? "files"
      : rightPanelTabRaw;

  // Auto-dismiss onboarding when a workspace is created through any path ("+", CLI, etc.).
  //
  // Subscribe to the COUNT (a primitive number), not the workspaces array.
  // The Rust backend rebuilds the snapshot on every emit, so the array ref
  // is fresh on every backend tick — agent tokens, git polls, hook events.
  // Subscribing to the array would re-run this entire `WorkspaceMain`
  // tree on every tick. Counting inside the selector returns a primitive
  // that compares with === and is stable across ticks unless workspaces
  // were actually added/removed.
  const onboardingMatchCount = useAppStore((s) => {
    if (!onboardingProjectDir) return 0;
    const ws = s.appState?.workspaces;
    if (!ws) return 0;
    let count = 0;
    for (const w of ws) {
      if (w.project_root === onboardingProjectDir || w.cwd === onboardingProjectDir) {
        count += 1;
      }
    }
    return count;
  });
  useEffect(() => {
    if (!onboardingProjectDir) return;
    if (onboardingMatchCount > 1) {
      setOnboardingProjectDir(null);
    }
  }, [onboardingProjectDir, onboardingMatchCount, setOnboardingProjectDir]);

  // Lazy-workspace-creation: when the flag is on and a client-side
  // chat draft is active, render the draft surface in place of the
  // workspace pane tree. In legacy chrome the PresetBar sits above the
  // draft (a preset click materialises the workspace via
  // `materializeWithPreset`); in GUI chrome that row is dropped — the
  // titlebar's draft variant hosts the same materialise-with-preset
  // affordance via `DraftAgentLauncher` (see title-bar.tsx).
  const lazyEnabled = useFeatureFlags((s) => s.enableLazyWorkspaceCreation);
  // GUI chrome (Agent Chat Beta): the title bar absorbs the tab strip +
  // preset launcher, so those stacked rows drop here. Off ⇒ legacy chrome
  // renders byte-identical.
  const enableAgentChat = useFeatureFlags((s) => s.enableAgentChat);
  const activeDraftId = useChatDraftStore((s) => s.activeDraftId);
  const activeDraft = useChatDraftStore((s) =>
    s.activeDraftId ? s.draftsById[s.activeDraftId] ?? null : null,
  );

  // This boundary owns every workspace content kind, including diff/editor
  // tabs that bypass PaneContainer. Stamp the optimistic target once its
  // content shell is in the DOM; the trace module turns this into a paint mark.
  useLayoutEffect(() => {
    if (!activeWorkspace) return;
    markOpenInteraction("pane-mounted", {
      target: activeWorkspace.workspace_id,
    });
  }, [activeWorkspace?.workspace_id]);

  if ((lazyEnabled || mobile) && activeDraftId && activeDraft) {
    return (
      <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
        {!enableAgentChat && !mobile && (
          <PresetBar
            workspaceId={null}
            draftId={activeDraft.draftId}
            disabled={activeDraft.promoting}
          />
        )}
        <div className="flex-1 min-h-0 overflow-hidden">
          <LazyBoundary label="chat draft" className="h-full">
            <DraftChatSurface />
          </LazyBoundary>
        </div>
      </div>
    );
  }

  if (!activeWorkspace) return null;

  // Onboarding wizard — renders in the content area for first-time project setup
  const isOnboarding =
    onboardingProjectDir &&
    (activeWorkspace.project_root === onboardingProjectDir ||
      activeWorkspace.cwd === onboardingProjectDir);

  if (isOnboarding) {
    return (
      <div className={cn("flex flex-1 min-h-0", enableAgentChat && !mobile && "pt-10")}>
        <LazyBoundary label="project onboarding" className="h-full">
          <ProjectOnboarding
            projectDir={onboardingProjectDir}
            tempWorkspaceId={activeWorkspace.workspace_id}
            onComplete={() => setOnboardingProjectDir(null)}
            onCancel={() => setOnboardingProjectDir(null)}
          />
        </LazyBoundary>
      </div>
    );
  }

  const showRightPanel = rightPanelTab !== null;
  // Full-expand only means anything while the panel is on screen. The store
  // clears the flag on collapse, but a stale `true` here would still be a
  // zero-width workspace column with nothing beside it.
  const maximized = showRightPanel && (mobile || rightPanelMaximized);
  // The stored width is what the user asked for; this is what fits right
  // now.
  const effectiveRightPanelWidth = resolveRightPanelWidth(
    storedRightPanelWidth,
    contentRowWidth,
  );
  const activeTab = activeWorkspace.tabs.find(
    (t) => t.tab_id === activeWorkspace.active_tab_id,
  );
  const activeSurface = activeWorkspace.surfaces.find(
    (surface) => surface.surface_id === activeTab?.surface_id,
  );
  const isSoleRootChat = activeSurface?.root.kind === "agent_chat";
  const underTitlebar = enableAgentChat && !mobile && isSoleRootChat;
  // A pinned details card takes the column's top-right corner; the chat
  // lane gives up that width so the conversation centres beside the card
  // instead of running under it.
  const laneForCard = underTitlebar && !maximized && detailsCardPinned;

  return (
    <div
      ref={contentRowRef}
      className={cn("flex flex-1 min-h-0 min-w-0 overflow-hidden", mobile && "relative")}
    >
      {/* Left: tab bar + preset bar + pane content. In GUI chrome the
          title bar hosts the tabs + launcher, so both rows are dropped.

          Full-expand collapses this column to zero width rather than
          unmounting it: terminals keep their PTYs, the transcript keeps its
          scroll position, and restoring is a single class flip. */}
      <div
        data-testid="workspace-content-column"
        data-maximized-away={maximized ? "true" : undefined}
        inert={mobile && showRightPanel ? true : undefined}
        aria-hidden={mobile && showRightPanel ? true : undefined}
        className={cn(
          "min-w-0 min-h-0 flex flex-col overflow-hidden",
          maximized && !mobile ? "w-0 flex-none" : "flex-1",
        )}
      >
        {!enableAgentChat && !mobile && <TabBar workspace={activeWorkspace} />}
        {!enableAgentChat && !mobile && (
          <PresetBar workspaceId={activeWorkspace.workspace_id} />
        )}
        <div
          data-testid="workspace-content-surface"
          // A lone chat runs its transcript under the floating titlebar;
          // fixed rows at the pane's top (the subagent breadcrumb) read
          // this to start below the band instead.
          data-under-titlebar={underTitlebar ? "true" : undefined}
          className={cn(
            "flex-1 min-h-0 overflow-hidden",
            enableAgentChat && !mobile && !isSoleRootChat && "pt-10",
          )}
          style={
            laneForCard ? { paddingRight: `${DETAILS_CARD_RESERVE_REM}rem` } : undefined
          }
        >
          {/* Must wrap the cache: retained transcripts are portalled from
              its provider, so that is where they read context from. */}
          <TranscriptTopInsetContext.Provider
            value={underTitlebar ? TITLEBAR_BAND_HEIGHT : 0}
          >
          <WorkspaceTranscriptCache workspace={activeWorkspace} enabled={enableAgentChat}>
          {activeTab?.kind === "diff" ? (
            <LazyBoundary label="diff" className="h-full">
              <DiffPane tabId={activeTab.tab_id} workspace={activeWorkspace} />
            </LazyBoundary>
          ) : activeTab?.kind === "editor" ? (
            <LazyBoundary label="editor" className="h-full">
              <EditorPane
                tabId={activeTab.tab_id}
                workspaceId={activeWorkspace.workspace_id}
              />
            </LazyBoundary>
          ) : (
            <PaneContainer workspace={activeWorkspace} />
          )}
          </WorkspaceTranscriptCache>
          </TranscriptTopInsetContext.Provider>
        </div>
      </div>

      {/* Right: panel spans full height (header aligns with tab bar) */}
      {showRightPanel && (
        <>
          {/* No handle while maximized — there is no second column left to
              drag the boundary against. */}
          {!maximized && (
            <RightPanelResizer
              width={effectiveRightPanelWidth}
              rowWidth={contentRowWidth}
            />
          )}
          <div
            data-testid="right-panel-column"
            className={cn(
              "h-full overflow-hidden",
              // Overlay tools at phone width. Shrinking the hidden transcript
              // to zero would remeasure its virtual rows and lose the reading position.
              mobile && "absolute inset-0 z-10 bg-background",
              maximized ? "min-w-0 flex-1" : "shrink-0",
            )}
            // Maximizing drops the inline width instead of overwriting it,
            // so restoring returns to the exact stored width with no
            // previous-width bookkeeping.
            style={maximized ? undefined : { width: effectiveRightPanelWidth }}
          >
            {/* The column takes its width in one frame (tweening it would
                reflow the transcript and refit every terminal on each
                frame), so only the panel's content eases in, clipped by
                the column. */}
            <div className="h-full animate-in fade-in-0 slide-in-from-right-2 duration-150 ease-drawer">
              <LazyBoundary label="right panel" className="h-full">
                <RightPanel
                  workspace={activeWorkspace}
                  activeTab={rightPanelTab}
                />
              </LazyBoundary>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
