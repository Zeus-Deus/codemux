import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useQueryClient } from "@tanstack/react-query";

import { UtilityPage } from "@/components/layout/utility-page";
import { useUIStore } from "@/stores/ui-store";
import { useAppStore } from "@/stores/app-store";
import { toast } from "@/lib/toast";
import { badgeKeys, rowKey, type PrRow } from "@/lib/pr-overview";
import {
  prHistoryKey,
  prOverviewKey,
  usePrOverview,
  type PrStateFilter,
} from "@/lib/pr-overview-query";
import { listPrsOverview, listPullRequests } from "@/tauri/commands";
import { escapeClaimedElsewhere } from "@/lib/escape-guard";
import { PrList } from "./pr-list";
import { PrTabStrip } from "./pr-tab-strip";
import { PrDetailColumn } from "./pr-detail-column";

const DEFAULT_PANEL_SHARE = 0.55;
const MIN_PANEL_WIDTH = 440;
const MIN_LIST_WIDTH = 360;

export function PullRequestsView() {
  const mobile = useMobileLayout();
  const setShowPullRequests = useUIStore((s) => s.setShowPullRequests);
  const pendingSelection = useUIStore((s) => s.pendingPrSelection);
  const clearPendingPrSelection = useUIStore((s) => s.clearPendingPrSelection);
  const markPrBadgeSeen = useUIStore((s) => s.markPrBadgeSeen);

  const [stateFilter, setStateFilter] = useState<PrStateFilter>("open");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [tabKeys, setTabKeys] = useState<string[]>([]);
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelWidth, setPanelWidth] = useState<number | null>(null);

  const {
    rows,
    viewerByRoot,
    failures,
    localOnly,
    roots,
    updatedAt,
    carried,
    carriedAt,
    allRootsFailed,
    refreshFailed,
    rateLimitedUntil,
    isLoading,
    refresh,
  } = usePrOverview(true, stateFilter, "page");

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || escapeClaimedElsewhere(event)) return;
      if (panelOpen) setPanelOpen(false);
      else setShowPullRequests(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [panelOpen, setShowPullRequests]);

  const workspaces = useAppStore((s) => s.appState?.workspaces);
  const workspaceByBranch = useMemo(() => {
    const map = new Map<string, string>();
    for (const ws of workspaces ?? []) {
      const root = ws.project_root ?? ws.cwd;
      if (root && ws.git_branch) map.set(`${root}\0${ws.git_branch}`, ws.workspace_id);
    }
    return map;
  }, [workspaces]);

  const byKey = useMemo(() => {
    const map = new Map<string, PrRow>();
    for (const row of rows) map.set(rowKey(row), row);
    return map;
  }, [rows]);

  useEffect(() => {
    markPrBadgeSeen(badgeKeys(rows, viewerByRoot));
  }, [rows, viewerByRoot, markPrBadgeSeen]);

  const openRow = useCallback((row: PrRow) => {
    const key = rowKey(row);
    setSelectedKey(key);
    setPanelOpen(true);
    setTabKeys((keys) => (keys.includes(key) ? keys : [...keys, key]));
  }, []);

  const moveTo = useCallback(
    (row: PrRow) => {
      if (panelOpen) openRow(row);
      else setSelectedKey(rowKey(row));
    },
    [panelOpen, openRow],
  );

  useEffect(() => {
    if (!pendingSelection) return;
    const row = byKey.get(rowKey(pendingSelection));
    if (!row) return;
    openRow(row);
    clearPendingPrSelection();
  }, [pendingSelection, byKey, openRow, clearPendingPrSelection]);

  const queryClient = useQueryClient();
  const lookedUp = useRef<string | null>(null);
  useEffect(() => {
    if (!pendingSelection) {
      lookedUp.current = null;
      return;
    }
    const key = rowKey(pendingSelection);
    if (byKey.has(key) || lookedUp.current === key) return;
    lookedUp.current = key;

    const selection = pendingSelection;
    const { projectRoot, number, url } = selection;
    const stillWanted = () => useUIStore.getState().pendingPrSelection === selection;
    void (async () => {
      const open = await queryClient
        .fetchQuery({
          queryKey: prOverviewKey(projectRoot),
          queryFn: () => listPrsOverview(projectRoot),
          staleTime: 0,
        })
        .catch(() => null);
      if (!stillWanted() || open?.items.some((item) => item.number === number)) return;

      const history = await queryClient
        .fetchQuery({
          queryKey: prHistoryKey(projectRoot, "all"),
          queryFn: () => listPullRequests(projectRoot, "all"),
          staleTime: 0,
        })
        .catch(() => null);
      if (!stillWanted()) return;
      if (history?.some((pr) => pr.number === number)) {
        setStateFilter("all");
        return;
      }

      clearPendingPrSelection();
      if (!url) {
        toast.error(`Couldn't find #${number}`);
        return;
      }
      toast.info(`Opening #${number} in the browser`, {
        description: "Codemux couldn't load it from the host.",
      });
      openUrl(url).catch((err) => toast.failure("Couldn't open the link", err));
    })();
  }, [pendingSelection, byKey, queryClient, clearPendingPrSelection]);

  const lastKnown = useRef(new Map<string, PrRow>());
  useEffect(() => {
    const open = new Set(tabKeys);
    for (const key of open) {
      const row = byKey.get(key);
      if (row) lastKnown.current.set(key, row);
    }
    for (const key of [...lastKnown.current.keys()]) {
      if (!open.has(key)) lastKnown.current.delete(key);
    }
  }, [byKey, tabKeys]);

  const rowFor = useCallback(
    (key: string): PrRow | null => byKey.get(key) ?? lastKnown.current.get(key) ?? null,
    [byKey],
  );

  const selected = selectedKey ? rowFor(selectedKey) : null;
  const tabs = tabKeys.map(rowFor).filter((row): row is PrRow => row != null);

  const closeTab = (key: string) => {
    setTabKeys((keys) => {
      const next = keys.filter((k) => k !== key);
      if (key === selectedKey) {
        const index = keys.indexOf(key);
        setSelectedKey(next[Math.min(index, next.length - 1)] ?? null);
      }
      if (next.length === 0) setPanelOpen(false);
      return next;
    });
  };

  const detailRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const startResize = (event: React.PointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = detailRef.current?.offsetWidth ?? MIN_PANEL_WIDTH;
    const bodyWidth = bodyRef.current?.clientWidth ?? window.innerWidth;
    const onMove = (moveEvent: PointerEvent) => {
      const next = Math.min(
        Math.max(startWidth - (moveEvent.clientX - startX), MIN_PANEL_WIDTH),
        Math.max(MIN_PANEL_WIDTH, bodyWidth - MIN_LIST_WIDTH),
      );
      setPanelWidth(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const openDetail = () => {
    if (selected) openRow(selected);
    requestAnimationFrame(() => detailRef.current?.focus());
  };

  const showPanel = panelOpen && selected !== null;

  return (
    <UtilityPage
      title="Pull requests"
      backLabel={mobile && showPanel ? "Back to pull requests" : "Close pull requests"}
      onBack={() => (mobile && showPanel ? setPanelOpen(false) : setShowPullRequests(false))}
    >
      <div ref={bodyRef} className="flex min-h-0 flex-1">
        <div
          className="flex min-h-0 min-w-0 flex-1 flex-col"
          style={{ display: mobile && showPanel ? "none" : undefined }}
        >
          <PrList
            rows={rows}
            viewerByRoot={viewerByRoot}
            workspaceByBranch={workspaceByBranch}
            failures={failures}
            rateLimitedUntil={rateLimitedUntil}
            hostCount={roots.length}
            localOnlyCount={localOnly.length}
            updatedAt={updatedAt}
            carried={carried}
            carriedAt={carriedAt}
            allRootsFailed={allRootsFailed}
            refreshFailed={refreshFailed}
            isLoading={isLoading}
            selectedKey={selectedKey}
            stateFilter={stateFilter}
            onStateFilter={setStateFilter}
            onSelect={moveTo}
            onOpen={openRow}
            onOpenDetail={openDetail}
            onRefresh={refresh}
          />
        </div>

        {showPanel && (
          <>
            <div
              hidden={mobile}
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize the pull request panel"
              data-testid="pr-list-resizer"
              onPointerDown={startResize}
              className="w-1 shrink-0 cursor-col-resize border-l border-line transition-colors duration-150 hover:bg-line-strong"
            />
            <div
              ref={detailRef}
              tabIndex={-1}
              data-testid="pr-detail-panel"
              className="flex min-h-0 min-w-0 flex-col bg-background outline-none"
              style={
                mobile
                  ? { flex: 1 }
                  : {
                      width: panelWidth ?? `${DEFAULT_PANEL_SHARE * 100}%`,
                      minWidth: MIN_PANEL_WIDTH,
                      maxWidth: `calc(100% - ${MIN_LIST_WIDTH}px)`,
                      flexShrink: 0,
                    }
              }
            >
              <PrTabStrip
                tabs={tabs}
                activeKey={selectedKey}
                candidates={rows}
                onSelect={openRow}
                onClose={closeTab}
                onClosePanel={() => setPanelOpen(false)}
                onOpenInBrowser={() => {
                  openUrl(selected.url).catch((err) => toast.failure("Couldn't open the link", err));
                }}
              />
              <div className="flex min-h-0 flex-1 flex-col">
                <PrDetailColumn
                  key={selectedKey}
                  row={selected}
                  existingWorkspaceId={
                    (selected.head_branch &&
                      workspaceByBranch.get(
                        `${selected.projectRoot}\0${selected.head_branch}`,
                      )) ||
                    null
                  }
                  viewerLogin={viewerByRoot.get(selected.projectRoot) ?? null}
                />
              </div>
            </div>
          </>
        )}
      </div>
    </UtilityPage>
  );
}
