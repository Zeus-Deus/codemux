import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderHook, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const mockListPrsOverview = vi.fn();
const mockListPrsOverviewStats = vi.fn();
const mockListPullRequests = vi.fn().mockResolvedValue([]);
const mockGithubRateLimit = vi.fn();
const mockRefreshGithubReadCache = vi.fn();

vi.mock("@/tauri/commands", () => ({
  listPrsOverview: (...a: unknown[]) => mockListPrsOverview(...a),
  listPrsOverviewStats: (...a: unknown[]) => mockListPrsOverviewStats(...a),
  listPullRequests: (...a: unknown[]) => mockListPullRequests(...a),
  githubRateLimit: (...a: unknown[]) => mockGithubRateLimit(...a),
  refreshGithubReadCache: (...a: unknown[]) => mockRefreshGithubReadCache(...a),
}));

const mockWorkspaces: {
  workspace_id: string;
  project_root: string | null;
  cwd: string;
  provider_kind: string | null;
}[] = [];

vi.mock("@/stores/app-store", () => ({
  useAppStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ appState: { workspaces: mockWorkspaces } }),
}));

import {
  usePrOverview,
  mergeStats,
  prOverviewKey,
  prOverviewStatsKey,
  _resetSnapshotWriteGuard,
} from "./pr-overview-query";
import { _resetRateLimitGate, clearRateLimitPause } from "./pr-rate-limit";
import {
  PR_SNAPSHOT_VERSION,
  prSnapshotKey,
  readPrOverviewSnapshot,
} from "./pr-overview-snapshot";
import type { PrRow } from "./pr-overview";

const ROOT = "/home/dev/projects/codemux";
const OTHER = "/home/dev/projects/site";

function item(over: Record<string, unknown> & { number: number }) {
  return {
    title: `pull request ${over.number}`,
    author: "juliusm",
    head_branch: `branch/${over.number}`,
    is_draft: false,
    additions: null,
    deletions: null,
    review_decision: null,
    checks: null,
    review_requested_from: [],
    updated_at: "2026-08-16T10:00:00Z",
    url: `https://github.com/example/codemux/pull/${over.number}`,
    ...over,
  };
}

function row(over: Partial<PrRow> & { number: number }): PrRow {
  return {
    title: `carried ${over.number}`,
    author: "juliusm",
    head_branch: `branch/${over.number}`,
    is_draft: false,
    additions: 5,
    deletions: 1,
    review_decision: null,
    checks: "passing",
    review_requested_from: [],
    updated_at: "2026-08-15T10:00:00Z",
    url: `https://github.com/example/codemux/pull/${over.number}`,
    projectRoot: ROOT,
    repo: "example/codemux",
    providerKind: "github",
    ...over,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

function wrapper() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retryDelay: 0, gcTime: 0 },
    },
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

function setRoots(...paths: string[]) {
  mockWorkspaces.length = 0;
  for (const path of paths) {
    mockWorkspaces.push({
      workspace_id: `ws-${path}`,
      project_root: path,
      cwd: path,
      provider_kind: "github",
    });
  }
}

function seedSnapshot(
  roots: string[],
  rows: PrRow[],
  viewerByRoot: Record<string, string>,
  savedAt = 1000,
) {
  localStorage.setItem(
    prSnapshotKey(roots),
    JSON.stringify({ version: PR_SNAPSHOT_VERSION, savedAt, rows, viewerByRoot }),
  );
}

const RATE_LIMITED = "GraphQL: API rate limit already exceeded for user ID 1.";

function spendBudget(resetSec: number) {
  mockGithubRateLimit.mockResolvedValue({
    graphql_remaining: 0,
    graphql_reset: resetSec,
    core_remaining: 1,
    core_reset: resetSec,
  });
}

beforeEach(() => {
  localStorage.clear();
  _resetSnapshotWriteGuard();
  _resetRateLimitGate();
  mockGithubRateLimit.mockReset();
  mockRefreshGithubReadCache.mockReset().mockResolvedValue(undefined);
  mockListPrsOverview.mockReset();
  mockListPrsOverviewStats.mockReset();
  mockListPullRequests.mockReset().mockResolvedValue([]);
  setRoots(ROOT);
});

afterEach(() => {
  cleanup();
});

describe("mergeStats", () => {
  it("fills a blank", () => {
    const merged = mergeStats(row({ number: 1, checks: null, additions: null }), new Map([
      [1, { number: 1, checks: "failing", additions: 12, deletions: 3 }],
    ]));
    expect(merged.checks).toBe("failing");
    expect(merged.additions).toBe(12);
  });

  it("leaves a row alone when the stats say nothing about it", () => {
    const original = row({ number: 1, checks: "passing" });
    expect(mergeStats(original, new Map())).toBe(original);
    expect(mergeStats(original, null)).toBe(original);
  });

  it("never blanks a value it has nothing to say about", () => {
    const merged = mergeStats(row({ number: 1, additions: 12, deletions: 3 }), new Map([
      [1, { number: 1, checks: "failing", additions: null, deletions: null }],
    ]));
    expect(merged.additions).toBe(12);
    expect(merged.deletions).toBe(3);
    expect(merged.checks).toBe("failing");
  });
});

describe("usePrOverview — fast then stats", () => {
  it("paints rows before the checks land, and merges them in after", async () => {
    mockListPrsOverview.mockResolvedValue({
      viewer: "mock-dev",
      items: [item({ number: 1 }), item({ number: 2 })],
    });
    const stats = deferred<unknown>();
    mockListPrsOverviewStats.mockReturnValue(stats.promise);

    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });

    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    expect(result.current.rows.map((r) => r.checks)).toEqual([null, null]);
    expect(result.current.rows[0].title).toBe("pull request 1");

    stats.resolve([
      { number: 1, checks: "failing", additions: 12, deletions: 3 },
      { number: 2, checks: "passing", additions: 1, deletions: 1 },
    ]);
    await waitFor(() => expect(result.current.rows[0].checks).toBe("failing"));
    expect(result.current.rows).toHaveLength(2);
    expect(result.current.rows[1].checks).toBe("passing");
    expect(result.current.rows[0].additions).toBe(12);
  });

  it("keeps the rows when the stats call fails", async () => {
    mockListPrsOverview.mockResolvedValue({
      viewer: "mock-dev",
      items: [item({ number: 1 })],
    });
    mockListPrsOverviewStats.mockRejectedValue("gh: could not compute status checks");

    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });

    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    await waitFor(() => expect(mockListPrsOverviewStats).toHaveBeenCalled());

    expect(result.current.rows).toHaveLength(1);
    expect(result.current.rows[0].checks).toBeNull();
    expect(result.current.failures).toHaveLength(0);
  });

  it("does not ask for stats when the host already answered", async () => {
    mockListPrsOverview.mockResolvedValue({
      viewer: "mock-glab",
      items: [item({ number: 1, checks: "passing" })],
    });

    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });

    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    expect(result.current.rows[0].checks).toBe("passing");
    expect(mockListPrsOverviewStats).not.toHaveBeenCalled();
  });
});

describe("usePrOverview — carried rows", () => {
  const seedRoot = () =>
    seedSnapshot([ROOT], [row({ number: 1 }), row({ number: 2 })], { [ROOT]: "mock-dev" });

  it("paints from the snapshot before any query resolves", () => {
    seedRoot();
    mockListPrsOverview.mockReturnValue(deferred<unknown>().promise);

    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });

    expect(result.current.rows).toHaveLength(2);
    expect(result.current.rows[0].title).toBe("carried 1");
    expect(result.current.carried).toBe(true);
    expect(result.current.carriedAt).toBe(1000);
    expect(result.current.viewerByRoot.get(ROOT)).toBe("mock-dev");
  });

  it("replaces carried rows wholesale when the host answers", async () => {
    seedRoot();
    const fast = deferred<unknown>();
    mockListPrsOverview.mockReturnValue(fast.promise);
    mockListPrsOverviewStats.mockResolvedValue([]);

    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });
    expect(result.current.rows.map((r) => r.number)).toEqual([1, 2]);

    fast.resolve({ viewer: "mock-dev", items: [item({ number: 9 })] });

    await waitFor(() => expect(result.current.carried).toBe(false));
    expect(result.current.rows.map((r) => r.number)).toEqual([9]);
    expect(result.current.carriedAt).toBeNull();
  });

  it("keeps carrying a root that has not answered while another has", async () => {
    setRoots(ROOT, OTHER);
    seedSnapshot(
      [ROOT, OTHER],
      [row({ number: 1 }), row({ number: 7, projectRoot: OTHER })],
      { [ROOT]: "mock-dev", [OTHER]: "mock-dev" },
    );
    const slow = deferred<unknown>();
    mockListPrsOverview.mockImplementation((path: string) =>
      path === ROOT
        ? Promise.resolve({ viewer: "mock-dev", items: [item({ number: 5 })] })
        : slow.promise,
    );
    mockListPrsOverviewStats.mockResolvedValue([]);

    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });

    await waitFor(() =>
      expect(result.current.rows.map((r) => r.number).sort()).toEqual([5, 7]),
    );
    expect(result.current.carried).toBe(true);
    expect(readPrOverviewSnapshot([ROOT, OTHER])?.savedAt).toBe(1000);
  });

  it("stops carrying a root once it has failed", async () => {
    setRoots(ROOT, OTHER);
    seedSnapshot(
      [ROOT, OTHER],
      [row({ number: 1 }), row({ number: 7, projectRoot: OTHER })],
      { [ROOT]: "mock-dev", [OTHER]: "mock-dev" },
    );
    mockListPrsOverview.mockImplementation((path: string) =>
      path === ROOT
        ? Promise.resolve({ viewer: "mock-dev", items: [item({ number: 5 })] })
        : Promise.reject("could not resolve host"),
    );
    mockListPrsOverviewStats.mockResolvedValue([]);

    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });

    await waitFor(() => expect(result.current.failures).toHaveLength(1));
    await waitFor(() => expect(result.current.carried).toBe(false));
    expect(result.current.rows.map((r) => r.number)).toEqual([5]);
    expect(result.current.carriedAt).toBeNull();

    await waitFor(() =>
      expect(readPrOverviewSnapshot([ROOT, OTHER])?.savedAt).not.toBe(1000),
    );
    const snapshot = readPrOverviewSnapshot([ROOT, OTHER])!;
    expect(snapshot.rows.map((r) => r.number)).toEqual([5]);
    expect(snapshot.viewerByRoot).toEqual({ [ROOT]: "mock-dev" });
  });

  it("keeps carrying a root that is merely slow, not failed", async () => {
    setRoots(ROOT, OTHER);
    seedSnapshot([ROOT, OTHER], [row({ number: 7, projectRoot: OTHER })], {
      [OTHER]: "mock-dev",
    });
    const slow = deferred<unknown>();
    mockListPrsOverview.mockImplementation((path: string) =>
      path === ROOT ? Promise.reject("could not resolve host") : slow.promise,
    );
    mockListPrsOverviewStats.mockResolvedValue([]);

    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });

    await waitFor(() => expect(result.current.failures).toHaveLength(1));
    expect(result.current.carried).toBe(true);
    expect(result.current.rows.map((r) => r.number)).toEqual([7]);
  });

  it("does not hydrate from a snapshot taken with a different root set", () => {
    seedSnapshot([ROOT, OTHER], [row({ number: 1 })], { [ROOT]: "mock-dev" });
    mockListPrsOverview.mockReturnValue(deferred<unknown>().promise);

    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });

    expect(result.current.rows).toHaveLength(0);
    expect(result.current.carried).toBe(false);
  });
});

describe("usePrOverview — recording a clean refresh", () => {
  it("writes the merged rows once every root has answered", async () => {
    mockListPrsOverview.mockResolvedValue({
      viewer: "mock-dev",
      items: [item({ number: 1 })],
    });
    mockListPrsOverviewStats.mockResolvedValue([
      { number: 1, checks: "failing", additions: 12, deletions: 3 },
    ]);

    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.rows[0]?.checks).toBe("failing"));

    await waitFor(() => expect(readPrOverviewSnapshot([ROOT])).not.toBeNull());
    const snapshot = readPrOverviewSnapshot([ROOT])!;
    expect(snapshot.rows[0].checks).toBe("failing");
    expect(snapshot.rows[0].additions).toBe(12);
  });

  it("has nothing to write when the only root failed", async () => {
    mockListPrsOverview.mockRejectedValue("could not resolve host");

    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.failures).toHaveLength(1));

    expect(readPrOverviewSnapshot([ROOT])).toBeNull();
    expect(result.current.allRootsFailed).toBe(true);
  });

  it("does not write the closed view over the open one", async () => {
    mockListPrsOverview.mockResolvedValue({ viewer: "mock-dev", items: [] });
    mockListPullRequests.mockResolvedValue([]);

    const { result } = renderHook(() => usePrOverview(true, "closed"), {
      wrapper: wrapper(),
    });
    await waitFor(() => expect(result.current.updatedAt).not.toBeNull());

    expect(readPrOverviewSnapshot([ROOT])).toBeNull();
  });
});

describe("usePrOverview — failure shape", () => {
  it("reports an unreachable root without failing, gating or forgetting the rest", async () => {
    setRoots(ROOT, OTHER);
    mockListPrsOverview.mockImplementation((path: string) =>
      path === ROOT
        ? Promise.resolve({ viewer: "mock-dev", items: [item({ number: 1 })] })
        : Promise.reject("could not resolve host github.com"),
    );
    mockListPrsOverviewStats.mockResolvedValue([
      { number: 1, checks: "passing", additions: 2, deletions: 0 },
    ]);

    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });

    await waitFor(() => expect(result.current.failures).toHaveLength(1));
    expect(result.current.allRootsFailed).toBe(false);
    expect(result.current.rows).toHaveLength(1);
    expect(result.current.rateLimitedUntil).toBe(0);
    expect(mockGithubRateLimit).not.toHaveBeenCalled();

    await waitFor(() => expect(readPrOverviewSnapshot([ROOT, OTHER])).not.toBeNull());
    const snapshot = readPrOverviewSnapshot([ROOT, OTHER])!;
    expect(snapshot.rows.map((r) => r.number)).toEqual([1]);
    expect(snapshot.viewerByRoot).toEqual({ [ROOT]: "mock-dev" });
  });

  it("counts a repository with no remote as local-only, not unreachable", async () => {
    setRoots(ROOT, OTHER);
    mockListPrsOverview.mockImplementation((path: string) =>
      path === ROOT
        ? Promise.reject("could not resolve host")
        : Promise.resolve({ viewer: null, items: [], local_only: true }),
    );

    const { result, rerender } = renderHook(
      ({ filter }: { filter: "open" | "all" }) => usePrOverview(true, filter),
      { wrapper: wrapper(), initialProps: { filter: "open" } },
    );

    await waitFor(() => expect(result.current.failures).toHaveLength(1));
    await waitFor(() => expect(result.current.localOnly).toHaveLength(1));
    expect(result.current.localOnly[0].path).toBe(OTHER);
    expect(result.current.allRootsFailed).toBe(true);
    expect(result.current.refreshFailed).toBe(true);

    rerender({ filter: "all" });
    await waitFor(() => expect(mockListPullRequests).toHaveBeenCalledWith(ROOT, "all"));
    expect(mockListPullRequests).not.toHaveBeenCalledWith(OTHER, expect.anything());
  });
});

function clientWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0, gcTime: 0 } },
  });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper: Wrapper };
}

function intervalOf(client: QueryClient, key: readonly unknown[]): unknown {
  const query = client.getQueryCache().find({ queryKey: key });
  return query?.observers[0]?.options.refetchInterval;
}

describe("usePrOverview — cadence", () => {
  it("gives the page the cadence a person notices", async () => {
    mockListPrsOverview.mockResolvedValue({ viewer: "mock-dev", items: [item({ number: 1 })] });
    mockListPrsOverviewStats.mockResolvedValue([]);

    const { client, wrapper } = clientWrapper();
    const { result } = renderHook(() => usePrOverview(true, "open", "page"), { wrapper });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));

    expect(intervalOf(client, prOverviewKey(ROOT))).toBe(60_000);
    await waitFor(() =>
      expect(intervalOf(client, prOverviewStatsKey(ROOT))).toBe(120_000),
    );
  });

  it("lets the unwatched watcher run slowly", async () => {
    mockListPrsOverview.mockResolvedValue({ viewer: "mock-dev", items: [item({ number: 1 })] });
    mockListPrsOverviewStats.mockResolvedValue([]);

    const { client, wrapper } = clientWrapper();
    const { result } = renderHook(() => usePrOverview(true), { wrapper });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));

    expect(intervalOf(client, prOverviewKey(ROOT))).toBe(300_000);
    await waitFor(() =>
      expect(intervalOf(client, prOverviewStatsKey(ROOT))).toBe(300_000),
    );
  });
});

describe("usePrOverview — manual refresh", () => {
  it("waits for GitHub cache invalidation before re-reading, and leaves other providers alone", async () => {
    setRoots(ROOT, OTHER);
    mockWorkspaces[1]!.provider_kind = "gitlab";
    mockListPrsOverview.mockResolvedValue({ viewer: "mock-dev", items: [item({ number: 1 })] });
    mockListPrsOverviewStats.mockResolvedValue([]);
    const clearCache = deferred<void>();
    mockRefreshGithubReadCache.mockReturnValue(clearCache.promise);
    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));
    const reads = mockListPrsOverview.mock.calls.length;

    act(() => result.current.refresh());
    expect(mockRefreshGithubReadCache.mock.calls).toEqual([[ROOT]]);
    expect(mockListPrsOverview).toHaveBeenCalledTimes(reads);
    mockListPrsOverview.mockResolvedValue({ viewer: "mock-dev", items: [item({ number: 9 })] });
    await act(async () => { clearCache.resolve(undefined); });
    await waitFor(() => expect(result.current.rows.map((row) => row.number)).toEqual([9, 9]));
    expect(mockListPrsOverview).toHaveBeenCalledTimes(reads + 2);
  });

  it("still re-reads when one cache invalidation fails", async () => {
    mockListPrsOverview.mockResolvedValue({ viewer: "mock-dev", items: [item({ number: 1 })] });
    mockListPrsOverviewStats.mockResolvedValue([]);
    mockRefreshGithubReadCache.mockRejectedValue("could not resolve host github.com");
    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    mockListPrsOverview.mockResolvedValue({ viewer: "mock-dev", items: [item({ number: 9 })] });

    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.rows[0]?.number).toBe(9));
    expect(mockRefreshGithubReadCache).toHaveBeenCalledWith(ROOT);
  });
});

describe("usePrOverview — the budget gate", () => {
  const RESET_SEC = Math.floor(Date.now() / 1000) + 900;

  it.each(["overview", "stats", "history"] as const)("pauses all roots when %s is refused first", async (read) => {
    setRoots(ROOT, OTHER);
    mockListPrsOverview.mockResolvedValue({ viewer: "mock-dev", items: [item({ number: 1 })] });
    mockListPrsOverviewStats.mockResolvedValue([]);
    mockListPullRequests.mockResolvedValue([]);
    const refused = { overview: mockListPrsOverview, stats: mockListPrsOverviewStats, history: mockListPullRequests }[read];
    refused.mockRejectedValue(RATE_LIMITED);
    spendBudget(RESET_SEC);

    const { client, wrapper } = clientWrapper();
    const { result } = renderHook(() => usePrOverview(true, read === "history" ? "all" : "open"), { wrapper });
    await waitFor(() => expect(result.current.rateLimitedUntil).toBe(RESET_SEC * 1000));
    expect(mockGithubRateLimit).toHaveBeenCalledTimes(1);
    expect(result.current.rows).toHaveLength(read === "overview" ? 0 : 2);
    expect(client.getQueryCache().find({ queryKey: prOverviewKey(ROOT) })?.observers[0]?.options.enabled).toBe(false);
    expect(client.getQueryCache().find({ queryKey: prOverviewKey(OTHER) })?.observers[0]?.options.enabled).toBe(false);
  });

  it("does not pause a repository metered by a different host", async () => {
    mockWorkspaces.length = 0;
    mockWorkspaces.push({
      workspace_id: "ws-gh",
      project_root: ROOT,
      cwd: ROOT,
      provider_kind: "github",
    });
    mockWorkspaces.push({
      workspace_id: "ws-gl",
      project_root: OTHER,
      cwd: OTHER,
      provider_kind: "gitlab",
    });
    mockListPrsOverview.mockImplementation((path: string) =>
      path === ROOT
        ? Promise.reject(RATE_LIMITED)
        : Promise.resolve({ viewer: "mock-dev", items: [item({ number: 4 })] }),
    );
    mockListPrsOverviewStats.mockResolvedValue([]);
    spendBudget(RESET_SEC);

    const { client, wrapper } = clientWrapper();
    const { result } = renderHook(() => usePrOverview(true), { wrapper });
    await waitFor(() => expect(result.current.rateLimitedUntil).toBeGreaterThan(0));

    const gh = client.getQueryCache().find({ queryKey: prOverviewKey(ROOT) });
    const gl = client.getQueryCache().find({ queryKey: prOverviewKey(OTHER) });
    expect(gh?.observers[0]?.options.enabled).toBe(false);
    expect(gl?.observers[0]?.options.enabled).toBe(true);
    expect(result.current.rows.map((r) => r.number)).toEqual([4]);
  });

  it("does not raise the gate on a host it cannot speak for", async () => {
    // A GitLab root saying "rate limit" is reporting a budget this gate
    // does not hold and `gh api rate_limit` cannot read.
    mockWorkspaces.length = 0;
    mockWorkspaces.push({
      workspace_id: "ws-gl",
      project_root: OTHER,
      cwd: OTHER,
      provider_kind: "gitlab",
    });
    mockListPrsOverview.mockRejectedValue("429: API rate limit exceeded for this project");
    mockListPrsOverviewStats.mockResolvedValue([]);

    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.failures).toHaveLength(1));

    expect(result.current.rateLimitedUntil).toBe(0);
    expect(mockGithubRateLimit).not.toHaveBeenCalled();
  });

  it("keeps the cooldown when the user presses Retry, then recovers when it lifts", async () => {
    mockListPrsOverview.mockRejectedValue(RATE_LIMITED);
    mockListPrsOverviewStats.mockResolvedValue([]);
    spendBudget(RESET_SEC);

    const { result } = renderHook(() => usePrOverview(true), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.rateLimitedUntil).toBeGreaterThan(0));

    mockListPrsOverview.mockResolvedValue({
      viewer: "mock-dev",
      items: [item({ number: 9 })],
    });
    const calls = mockListPrsOverview.mock.calls.length;
    act(() => result.current.refresh());
    expect(result.current.rateLimitedUntil).toBeGreaterThan(0);
    expect(mockListPrsOverview).toHaveBeenCalledTimes(calls);
    expect(mockRefreshGithubReadCache).not.toHaveBeenCalled();
    act(() => clearRateLimitPause());

    await waitFor(() => expect(result.current.rows).toHaveLength(1));
    expect(result.current.rows[0]?.number).toBe(9);
    expect(result.current.rateLimitedUntil).toBe(0);
  });
});

describe("usePrOverview — the gate can be raised more than once", () => {
  it("goes back up when the timer lifts the pause, on a root that already has rows", async () => {
    // Two things at once, and the second is why the first is written
    // this way.
    //
    // The timer path only lifts the gate and leaves the re-fetch to the observers
    // re-enabling. That is the path that actually runs in production —
    // nobody is watching at 03:00 to press the button.
    //
    // And the root *succeeds first*, which is what makes this a real
    // test of the dependency. A query that has never held data has its
    // error cleared on every refetch, so the offending path goes null
    // and back and the effect re-fires on the path alone — the shape
    // every other test here has, and the shape the bug hides behind. A
    // root with rows keeps its error across refetches, so the timestamp
    // is genuinely the only thing that changes between two refusals.
    //
    // The failure this guards against is subtle and total: if the effect that
    // raises the gate keys off something that does not change between two
    // refusals, the gate goes up exactly once per session, and every later
    // pause lifts into a page that resumes hammering a host still refusing it.
    const RESET_SEC = Math.floor(Date.now() / 1000) + 900;
    mockListPrsOverview
      .mockResolvedValueOnce({ viewer: "mock-dev", items: [item({ number: 3 })] })
      .mockRejectedValue(RATE_LIMITED);
    mockListPrsOverviewStats.mockResolvedValue([]);
    spendBudget(RESET_SEC);

    const { client, wrapper } = clientWrapper();
    const { result } = renderHook(() => usePrOverview(true), { wrapper });
    await waitFor(() => expect(result.current.rows).toHaveLength(1));

    await act(async () => {
      await client.refetchQueries({ queryKey: prOverviewKey(ROOT) });
    });
    await waitFor(() => expect(result.current.rateLimitedUntil).toBeGreaterThan(0));
    expect(mockGithubRateLimit).toHaveBeenCalledTimes(1);
    expect(result.current.rows.map((r) => r.number)).toEqual([3]);

    act(() => clearRateLimitPause());

    await waitFor(() => expect(mockGithubRateLimit).toHaveBeenCalledTimes(2));
    expect(result.current.rateLimitedUntil).toBeGreaterThan(0);
  });

  it("does not raise the gate again on a refusal from before the pause", async () => {
    const RESET_SEC = Math.floor(Date.now() / 1000) + 900;
    setRoots(ROOT, OTHER);
    const calls = new Map<string, number>();
    const rootRefetch = deferred<unknown>();
    mockListPrsOverview.mockImplementation((path: string) => {
      const n = (calls.get(path) ?? 0) + 1;
      calls.set(path, n);
      if (n === 1) return Promise.resolve({ viewer: "mock-dev", items: [item({ number: n })] });
      if (n === 2) return Promise.reject(RATE_LIMITED);
      return path === ROOT
        ? rootRefetch.promise
        : Promise.resolve({ viewer: "mock-dev", items: [item({ number: 7 })] });
    });
    mockListPrsOverviewStats.mockResolvedValue([]);
    spendBudget(RESET_SEC);

    const { client, wrapper } = clientWrapper();
    const { result } = renderHook(() => usePrOverview(true), { wrapper });
    await waitFor(() => expect(result.current.rows).toHaveLength(2));

    await act(async () => {
      await client.refetchQueries({ predicate: (q) => q.queryKey[1] === "overview" });
    });
    await waitFor(() => expect(result.current.rateLimitedUntil).toBeGreaterThan(0));
    expect(result.current.failures).toHaveLength(2);
    expect(mockGithubRateLimit).toHaveBeenCalledTimes(1);

    act(() => clearRateLimitPause());

    await waitFor(() => expect(result.current.rows.map((r) => r.number)).toContain(7));
    expect(result.current.failures.map((f) => f.root.path)).toEqual([ROOT]);
    expect(mockGithubRateLimit).toHaveBeenCalledTimes(1);
    expect(result.current.rateLimitedUntil).toBe(0);

    rootRefetch.resolve({ viewer: "mock-dev", items: [item({ number: 8 })] });
    await waitFor(() => expect(result.current.failures).toHaveLength(0));
    expect(mockGithubRateLimit).toHaveBeenCalledTimes(1);
    expect(result.current.rateLimitedUntil).toBe(0);
  });
});
