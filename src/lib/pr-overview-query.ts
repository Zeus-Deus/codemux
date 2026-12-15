/**
 * One fetch of the pull-request overview, shared by three surfaces.
 *
 * The page, the sidebar badge and the palette's `pr ` mode all want the
 * same rows. They share a query key rather than a fetch each, so opening
 * the page costs nothing the badge hasn't already paid for, and the
 * badge exists before the page has ever been opened.
 *
 * Two things make the first paint fast rather than merely correct:
 *
 * - **The list is fetched in two halves.** The cheap half (who, what,
 *   which branch, who it is waiting on) paints; the expensive half (CI
 *   rollup, line counts) arrives behind it and is *merged* into the rows
 *   already on screen. Merging only ever fills blanks — a slow or failed
 *   stats call can never take a value off the page.
 * - **The last list survives the process.** On mount, before any query
 *   has resolved, rows come from `localStorage`. They are marked
 *   `carried`, labelled with their age, and replaced wholesale per root
 *   the moment that root's real answer lands.
 */

import { useEffect, useMemo } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";

import {
  listPrsOverview,
  listPrsOverviewStats,
  listPullRequests,
  refreshGithubReadCache,
} from "@/tauri/commands";
import {
  budgetApplies,
  isRateLimitError,
  prQueryRetry,
  noteRateLimited,
  useRateLimitPause,
} from "@/lib/pr-rate-limit";
import { usePrPollingActive } from "@/hooks/use-pr-polling-active";
import { useAppStore } from "@/stores/app-store";
import { repoSlugFromUrl } from "@/lib/source-control";
import type { PrRow } from "@/lib/pr-overview";
import { rowKey } from "@/lib/pr-overview";
import {
  prSnapshotKey,
  readPrOverviewSnapshot,
  writePrOverviewSnapshot,
} from "@/lib/pr-overview-snapshot";
import type { PrOverviewStats, PullRequestInfo } from "@/tauri/types";

export type PrOverviewMode = "page" | "watch";

export const PR_OVERVIEW_REFETCH_MS = 60_000;

const LIST_REFETCH_MS: Record<PrOverviewMode, number> = {
  page: PR_OVERVIEW_REFETCH_MS,
  watch: 300_000,
};

const STATS_REFETCH_MS: Record<PrOverviewMode, number> = {
  page: 120_000,
  watch: 300_000,
};

export const prOverviewKey = (projectRoot: string) =>
  ["prs", "overview", projectRoot] as const;

export const prOverviewStatsKey = (projectRoot: string) =>
  ["prs", "overview-stats", projectRoot] as const;

export interface ProjectRoot {
  path: string;
  providerKind: string | null;
  name: string;
}

export function useProjectRoots(): ProjectRoot[] {
  const workspaces = useAppStore((s) => s.appState?.workspaces);
  return useMemo(() => {
    const roots = new Map<string, ProjectRoot>();
    for (const ws of workspaces ?? []) {
      const path = ws.project_root ?? ws.cwd;
      if (!path) continue;
      const existing = roots.get(path);
      if (existing) {
        if (existing.providerKind == null && ws.provider_kind) {
          existing.providerKind = ws.provider_kind;
        }
        continue;
      }
      roots.set(path, {
        path,
        providerKind: ws.provider_kind ?? null,
        name: path.split(/[/\\]/).filter(Boolean).pop() ?? path,
      });
    }
    return [...roots.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [workspaces]);
}

export interface RootFailure {
  root: ProjectRoot;
  message: string;
}

export type PrStateFilter = "open" | "closed" | "all";

export const prHistoryKey = (projectRoot: string, state: PrStateFilter) =>
  ["prs", "history", projectRoot, state] as const;

/**
 * A closed or merged pull request, in row shape.
 *
 * `list_pull_requests` is the cheap historical list and carries no CI
 * rollup, so the row draws no dot rather than a green one it can't
 * stand behind.
 */
function historyRow(pr: PullRequestInfo, root: ProjectRoot): PrRow {
  return {
    number: pr.number,
    title: pr.title,
    author: pr.author ?? "",
    head_branch: pr.head_branch,
    is_draft: pr.is_draft,
    additions: pr.additions,
    deletions: pr.deletions,
    review_decision: pr.review_decision,
    checks:
      pr.checks_passing === true
        ? "passing"
        : pr.checks_passing === false
          ? "failing"
          : null,
    review_requested_from: pr.review_requests ?? [],
    updated_at: pr.updated_at,
    url: pr.url,
    state: pr.state,
    projectRoot: root.path,
    repo: repoSlugFromUrl(pr.url) ?? root.name,
    providerKind: root.providerKind ?? "github",
  };
}

export function mergeStats(
  row: PrRow,
  stats: ReadonlyMap<number, PrOverviewStats> | null,
): PrRow {
  const stat = stats?.get(row.number);
  if (!stat) return row;
  const checks = stat.checks ?? row.checks;
  const additions = stat.additions ?? row.additions;
  const deletions = stat.deletions ?? row.deletions;
  if (checks === row.checks && additions === row.additions && deletions === row.deletions) {
    return row;
  }
  return { ...row, checks, additions, deletions };
}

export interface PrOverviewResult {
  rows: PrRow[];
  viewerByRoot: Map<string, string | null>;
  failures: RootFailure[];
  localOnly: ProjectRoot[];
  roots: ProjectRoot[];
  updatedAt: number | null;
  carried: boolean;
  carriedAt: number | null;
  allRootsFailed: boolean;
  refreshFailed: boolean;
  rateLimitedUntil: number;
  isLoading: boolean;
  refresh: () => void;
}

let lastSnapshotWrite = "";

export function _resetSnapshotWriteGuard(): void {
  lastSnapshotWrite = "";
}

export function usePrOverview(
  enabled = true,
  stateFilter: PrStateFilter = "open",
  mode: PrOverviewMode = "watch",
): PrOverviewResult {
  const roots = useProjectRoots();
  const queryClient = useQueryClient();

  const rateLimitedUntil = useRateLimitPause();
  const pollingActive = usePrPollingActive();
  const canFetch = (root: ProjectRoot) =>
    enabled && pollingActive && (rateLimitedUntil === 0 || !budgetApplies(root.providerKind));

  const listRefetchMs = LIST_REFETCH_MS[mode];
  const statsRefetchMs = STATS_REFETCH_MS[mode];

  const results = useQueries({
    queries: roots.map((root) => ({
      queryKey: prOverviewKey(root.path),
      queryFn: () => listPrsOverview(root.path),
      enabled: canFetch(root),
      staleTime: listRefetchMs,
      refetchInterval: listRefetchMs,
      refetchOnWindowFocus: false,
      retry: prQueryRetry,
    })),
  });

  const needsStats = results.map(
    (result) => result.data?.items.some((item) => item.checks == null) ?? false,
  );

  const statsResults = useQueries({
    queries: roots.map((root, i) => ({
      queryKey: prOverviewStatsKey(root.path),
      queryFn: () => listPrsOverviewStats(root.path),
      enabled: canFetch(root) && needsStats[i],
      staleTime: statsRefetchMs,
      refetchInterval: statsRefetchMs,
      refetchOnWindowFocus: false,
      retry: false,
    })),
  });

  const wantsHistory = stateFilter !== "open";
  const historyResults = useQueries({
    queries: roots.map((root, i) => ({
      queryKey: prHistoryKey(root.path, stateFilter),
      queryFn: () => listPullRequests(root.path, stateFilter === "closed" ? "closed" : "all"),
      enabled: canFetch(root) && wantsHistory && !results[i]?.data?.local_only,
      refetchOnWindowFocus: false,
      staleTime: listRefetchMs,
      retry: prQueryRetry,
    })),
  });

  const rootPaths = useMemo(() => roots.map((root) => root.path), [roots]);
  const storageKey = rootPaths.length > 0 ? prSnapshotKey(rootPaths) : "";
  const snapshot = useMemo(
    () => (storageKey ? readPrOverviewSnapshot(rootPaths) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storageKey],
  );

  const rows: PrRow[] = [];
  const viewerByRoot = new Map<string, string | null>();
  const failures: RootFailure[] = [];
  const localOnly: ProjectRoot[] = [];
  let updatedAt: number | null = null;
  let statsUpdatedAt = 0;
  let isLoading = false;
  let carried = false;
  let statsPending = false;
  let anyRootFresh = false;
  let rateLimitedRoot: string | null = null;
  let rateLimitedAt = 0;
  let rateLimitedError: unknown;
  roots.forEach((root, i) => {
    if (!budgetApplies(root.providerKind)) return;
    for (const result of [results[i], statsResults[i], historyResults[i]]) {
      if (result?.isError && isRateLimitError(result.error) && result.errorUpdatedAt >= rateLimitedAt) {
        rateLimitedRoot = root.path;
        rateLimitedAt = result.errorUpdatedAt;
        rateLimitedError = result.error;
      }
    }
  });

  results.forEach((result, i) => {
    const root = roots[i];
    if (!root) return;
    if (result.isLoading) isLoading = true;

    if (result.data?.local_only) {
      localOnly.push(root);
      return;
    }

    if (result.data) {
      anyRootFresh = true;
      viewerByRoot.set(root.path, result.data.viewer);

      const stats = statsResults[i]?.data ?? null;
      const byNumber = stats ? new Map(stats.map((stat) => [stat.number, stat])) : null;
      if (needsStats[i] && statsResults[i]?.isLoading) statsPending = true;
      const statsAt = statsResults[i]?.dataUpdatedAt ?? 0;
      if (statsAt > statsUpdatedAt) statsUpdatedAt = statsAt;

      for (const item of result.data.items) {
        rows.push(
          mergeStats(
            {
              ...item,
              projectRoot: root.path,
              repo: repoSlugFromUrl(item.url) ?? root.name,
              providerKind: root.providerKind ?? "github",
            },
            byNumber,
          ),
        );
      }
    } else if (snapshot && !result.isError) {
      const carriedRows = snapshot.rows.filter((row) => row.projectRoot === root.path);
      if (carriedRows.length > 0 || root.path in snapshot.viewerByRoot) {
        carried = true;
        rows.push(...carriedRows);
        viewerByRoot.set(root.path, snapshot.viewerByRoot[root.path] ?? null);
      }
    }

    if (result.dataUpdatedAt > 0) {
      updatedAt = Math.max(updatedAt ?? 0, result.dataUpdatedAt);
    }
    if (result.isError) {
      failures.push({ root, message: String(result.error) });
    }
  });

  if (wantsHistory) {
    const seen = new Set(rows.map(rowKey));
    historyResults.forEach((result, i) => {
      const root = roots[i];
      if (!root || !result.data) return;
      for (const pr of result.data as PullRequestInfo[]) {
        const row = historyRow(pr, root);
        if (seen.has(rowKey(row))) continue;
        seen.add(rowKey(row));
        rows.push(row);
      }
    });
  }

  const visible =
    stateFilter === "closed"
      ? rows.filter((row) => row.state && row.state.toUpperCase() !== "OPEN")
      : rows;

  const canWrite =
    stateFilter === "open" &&
    anyRootFresh &&
    !carried &&
    !statsPending &&
    updatedAt != null &&
    storageKey !== "";
  const writeToken = canWrite ? `${storageKey}|${updatedAt}|${statsUpdatedAt}` : "";

  useEffect(() => {
    if (!writeToken || writeToken === lastSnapshotWrite) return;
    lastSnapshotWrite = writeToken;
    writePrOverviewSnapshot(rootPaths, rows, viewerByRoot, updatedAt ?? Date.now());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [writeToken]);

  useEffect(() => {
    if (!rateLimitedRoot) return;
    void noteRateLimited(rateLimitedRoot, rateLimitedAt, rateLimitedError);
  }, [rateLimitedRoot, rateLimitedAt, rateLimitedError]);

  const refresh = () => {
    if (rateLimitedUntil > 0) return;
    void (async () => {
      await Promise.allSettled(
        roots.filter((root) => budgetApplies(root.providerKind))
          .map((root) => refreshGithubReadCache(root.path)),
      );
      queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] === "prs" });
    })();
  };

  return {
    rows: visible,
    viewerByRoot,
    failures,
    localOnly,
    roots,
    updatedAt,
    carried,
    carriedAt: carried ? (snapshot?.savedAt ?? null) : null,
    allRootsFailed:
      roots.length > localOnly.length && failures.length === roots.length - localOnly.length,
    refreshFailed: failures.length > 0 && !anyRootFresh && !isLoading,
    rateLimitedUntil,
    isLoading,
    refresh,
  };
}
