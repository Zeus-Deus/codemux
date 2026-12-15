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

function RightPanelResizer({
  width,
  rowWidth,
}: {
  width: number;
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

      const panelEl = handle?.nextElementSibling as HTMLElement | null;
      let lastWidth = 0;

      const rowRect = handle?.parentElement?.getBoundingClientRect();
      const rowWidth = rowRect?.width ?? window.innerWidth;
      const rowRight = rowRect?.right ?? window.innerWidth;

      const body = document.body;
      const prevCursor = body.style.cursor;
      const prevUserSelect = body.style.userSelect;
      body.style.cursor = "col-resize";
      body.style.userSelect = "none";

      const onMove = (ev: PointerEvent) => {
        const width = clampRightPanelWidth(rowRight - ev.clientX, rowWidth);
        lastWidth = width;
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
  useEffect(() => {
    useUIStore.getState().setRightPanelRowWidth(contentRowWidth);
  }, [contentRowWidth]);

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
  const maximized = showRightPanel && (mobile || rightPanelMaximized);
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
  const laneForCard = underTitlebar && !maximized && detailsCardPinned;

  return (
    <div
      ref={contentRowRef}
      className={cn("flex flex-1 min-h-0 min-w-0 overflow-hidden", mobile && "relative")}
    >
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
          data-under-titlebar={underTitlebar ? "true" : undefined}
          className={cn(
            "flex-1 min-h-0 overflow-hidden",
            enableAgentChat && !mobile && !isSoleRootChat && "pt-10",
          )}
          style={
            laneForCard ? { paddingRight: `${DETAILS_CARD_RESERVE_REM}rem` } : undefined
          }
        >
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

      {showRightPanel && (
        <>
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
              mobile && "absolute inset-0 z-10 bg-background",
              maximized ? "min-w-0 flex-1" : "shrink-0",
            )}
            style={maximized ? undefined : { width: effectiveRightPanelWidth }}
          >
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
