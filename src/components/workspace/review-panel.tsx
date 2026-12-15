import { useState, useEffect, useCallback, useMemo } from "react";
import { useQuery, useQueryClient, type QueryStatus } from "@tanstack/react-query";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import {
  checkGithubRepo,
  getBranchPullRequest,
  getPullRequestChecks,
  getPrReviewComments,
  getPrInlineComments,
  getGitBranchInfo,
  gitPushChanges,
  getDefaultBranch,
  refreshWorkspacePr,
} from "@/tauri/commands";
import type {
  WorkspaceSnapshot,
  GhStatus,
  ProviderAuthStatus,
  ProviderOperations,
  PullRequestInfo,
  CheckInfo,
  ReviewComment,
  InlineReviewComment,
} from "@/tauri/types";
import {
  providerForWorkspace,
  repoSlugFromUrl,
  type ProviderPresentation,
} from "@/lib/source-control";
import {
  fetchProviderAuth,
  getCachedProviderAuth,
  NO_OPERATIONS,
  PROVIDER_AUTH_TTL_MS,
  _resetProviderAuthCache,
} from "@/lib/provider-auth";
import { isPrOnCurrentBranch } from "@/components/github/pr-status-icon";
import { toast } from "@/lib/toast";
import { useUIStore } from "@/stores/ui-store";
import { CreatePrForm } from "./review/create-pr-form";
import { ReviewDetail } from "./review/review-detail";
import { usePrRefresh } from "./review/use-pr-refresh";
import { ReviewThreads } from "./review/review-threads";
import { IncomingPrsView } from "./review/incoming-prs-view";
import {
  BranchLocalOnlyState,
  CliMissingState,
  NoPullRequestState,
  NoRemoteState,
  RepoUnreachableState,
  SignedOutState,
  UnsupportedHostState,
} from "./review/review-empty-states";

import { usePrPollingActive } from "@/hooks/use-pr-polling-active";
import { budgetApplies, prQueryRetry, usePrRefusal, useRateLimitPause } from "@/lib/pr-rate-limit";
import {
  checksAreSettled,
  PR_PENDING_POLL_MS,
  PR_SETTLED_POLL_MS,
  PR_CONVERSATION_POLL_MS,
} from "@/lib/pr-polling";

interface Props {
  workspace: WorkspaceSnapshot;
}

// ── Module-level caches with TTL ──
//
// Only successful results are cached. NotAuthenticated/NotInstalled and
// "no integration for this repo" responses bypass the cache so the user
// sees the recovery (e.g. after a CLI login or after a `git remote add
// origin`) on the next probe, not 60 seconds later. While one of those
// states is on screen the panel re-probes on its own (`useRecheckWhile`).
//
// The auth half of this lives in `@/lib/provider-auth`, shared with the
// composer and the new-workspace preflight and keyed by *path* as well
// as product — a slot keyed by product alone would serve one self-hosted
// instance's login for another's workspace, which is the very thing the
// host-scoped probe exists to prevent.
export const CACHE_TTL_MS = PROVIDER_AUTH_TTL_MS;

interface CacheEntry<T> { value: T; ts: number; }

type ProviderGate = GhStatus | { status: "Unsupported"; hasRemote: boolean };

/**
 * While the pane is waiting on a fix made outside Codemux (a CLI login,
 * an install, a `git remote add`), it asks again on window focus and on
 * a short clock, so the fix shows up without switching panes. The clock
 * stops after a while; focus and "Check again" keep working after that.
 */
const RECHECK_INTERVAL_MS = 5_000;
const RECHECK_WINDOW_MS = 120_000;

function useRecheckWhile(active: boolean, recheck: () => void) {
  useEffect(() => {
    if (!active) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      if (Date.now() - startedAt >= RECHECK_WINDOW_MS) {
        window.clearInterval(timer);
        return;
      }
      if (document.visibilityState === "visible") recheck();
    }, RECHECK_INTERVAL_MS);
    window.addEventListener("focus", recheck);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", recheck);
    };
  }, [active, recheck]);
}

const repoCheckCache = new Map<string, CacheEntry<boolean>>();

function cachedStatus(cwd: string, kind: string): ProviderAuthStatus | null {
  return getCachedProviderAuth(cwd, kind);
}

export function getCachedRepoCheck(key: string): boolean | undefined {
  const entry = repoCheckCache.get(key);
  if (!entry || Date.now() - entry.ts > CACHE_TTL_MS) {
    repoCheckCache.delete(key);
    return undefined;
  }
  return entry.value;
}

export function setCachedRepoCheck(key: string, value: boolean): void {
  if (!value) return;
  repoCheckCache.set(key, { value, ts: Date.now() });
}

export function _resetCaches(): void {
  repoCheckCache.clear();
  _resetProviderAuthCache();
}

async function fetchProviderAuthStatus(
  cwd: string,
  provider: ProviderPresentation,
): Promise<ProviderAuthStatus> {
  return fetchProviderAuth(cwd, provider.kind);
}

function toProviderGate(status: ProviderAuthStatus): ProviderGate {
  if (!status.supported) {
    return { status: "Unsupported", hasRemote: status.has_remote !== false };
  }
  if (!status.installed) return { status: "NotInstalled" };
  if (!status.authenticated) return { status: "NotAuthenticated" };
  return { status: "Authenticated", username: status.username ?? "" };
}

function ReviewSkeleton() {
  return (
    <div className="space-y-3 p-3">
      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5">
          <Skeleton className="h-4 w-14" />
          <Skeleton className="h-3 w-8" />
        </div>
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-3 w-1/3" />
      </div>
      <Skeleton className="h-3 w-24" />
      <div className="space-y-1">
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-2/3" />
      </div>
      <Skeleton className="h-7 w-full" />
    </div>
  );
}

export function ReviewPanel({ workspace }: Props) {
  const cwd = workspace.worktree_path ?? workspace.cwd;
  const provider = providerForWorkspace(workspace);
  const [justCreated, setJustCreated] = useState<PullRequestInfo | null>(null);

  const hasPr =
    justCreated != null ||
    (workspace.pr_number != null &&
      isPrOnCurrentBranch(workspace.pr_head_branch, workspace.git_branch));
  const prNumber = workspace.pr_number ?? justCreated?.number ?? null;

  useEffect(() => {
    if (workspace.pr_number != null) setJustCreated(null);
  }, [workspace.pr_number]);

  const [ghStatus, setGhStatus] = useState<ProviderGate | null>(() => {
    const cached = cachedStatus(cwd, provider.kind);
    return cached ? toProviderGate(cached) : null;
  });
  const [operations, setOperations] = useState<ProviderOperations>(
    () => cachedStatus(cwd, provider.kind)?.operations ?? NO_OPERATIONS,
  );
  const [repoSupported, setRepoSupported] = useState<boolean | null>(
    getCachedRepoCheck(cwd) ?? null,
  );
  const [initialLoading, setInitialLoading] = useState(
    cachedStatus(cwd, provider.kind) === null ||
      getCachedRepoCheck(cwd) === undefined,
  );
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [pushing, setPushing] = useState(false);

  const queryClient = useQueryClient();
  const [defaultBranch, setDefaultBranch] = useState<string | null>(null);
  const incomingRefreshKey = 0;

  const isBaseBranch = defaultBranch != null && workspace.git_branch === defaultBranch;

  useEffect(() => {
    getDefaultBranch(cwd).then(setDefaultBranch).catch(() => setDefaultBranch(null));
  }, [cwd]);

  const [authProbe, setAuthProbe] = useState(0);
  const recheckAuth = useCallback(() => setAuthProbe((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const status = await fetchProviderAuthStatus(cwd, provider);
        if (cancelled) return;
        const gate = toProviderGate(status);

        if (gate.status === "Authenticated") {
          let isRepo = getCachedRepoCheck(cwd);
          if (isRepo === undefined) {
            isRepo = await checkGithubRepo(cwd);
            setCachedRepoCheck(cwd, isRepo);
          }
          if (cancelled) return;
          setRepoSupported(isRepo);
        }
        setGhStatus(gate);
        setOperations(status.operations ?? NO_OPERATIONS);
      } catch (err) {
        console.error("Source control auth init failed:", err);
      } finally {
        if (!cancelled) setInitialLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cwd, provider, authProbe]);

  const awaitingOutsideFix =
    ghStatus?.status === "NotInstalled" ||
    ghStatus?.status === "NotAuthenticated" ||
    (ghStatus?.status === "Unsupported" && !ghStatus.hasRemote);
  useRecheckWhile(awaitingOutsideFix, recheckAuth);

  const pollingActive = usePrPollingActive();
  const paused = useRateLimitPause() > 0 && budgetApplies(provider.kind);
  const checksKey = ["pr", "checks", workspace.workspace_id, prNumber] as const;
  const watchingSince = useMemo(() => Date.now(), [cwd, prNumber]);
  const pollMsFor = (state: { data?: CheckInfo[]; status: QueryStatus } | undefined) =>
    checksAreSettled(
      state?.data,
      state?.status === "error",
      { state: workspace.pr_state },
      Date.now() - watchingSince,
    )
      ? PR_SETTLED_POLL_MS
      : PR_PENDING_POLL_MS;
  const detailsEnabled =
    pollingActive &&
    !paused &&
    !initialLoading &&
    ghStatus?.status === "Authenticated" &&
    repoSupported === true &&
    hasPr;

  const prDetailQuery = useQuery({
    queryKey: ["pr", "detail", workspace.workspace_id, prNumber] as const,
    queryFn: () => getBranchPullRequest(cwd),
    enabled: detailsEnabled,
    staleTime: PR_PENDING_POLL_MS,
    refetchOnWindowFocus: false,
    refetchInterval: () => pollMsFor(queryClient.getQueryState<CheckInfo[]>(checksKey)),
    retry: prQueryRetry,
  });

  const checksQuery = useQuery({
    queryKey: checksKey,
    queryFn: () => getPullRequestChecks(cwd),
    enabled: detailsEnabled,
    staleTime: PR_PENDING_POLL_MS,
    refetchOnWindowFocus: false,
    refetchInterval: (query) => pollMsFor(query.state),
    retry: prQueryRetry,
  });

  const reviewsQuery = useQuery({
    queryKey: ["pr", "reviews", workspace.workspace_id, prNumber] as const,
    queryFn: () => getPrReviewComments(cwd),
    enabled: detailsEnabled,
    staleTime: PR_CONVERSATION_POLL_MS,
    refetchOnWindowFocus: false,
    refetchInterval: PR_CONVERSATION_POLL_MS,
    retry: prQueryRetry,
  });

  const inlineQuery = useQuery({
    queryKey: ["pr", "inline", workspace.workspace_id, prNumber] as const,
    queryFn: () => {
      if (prNumber == null) return Promise.resolve([] as InlineReviewComment[]);
      return getPrInlineComments(cwd, prNumber);
    },
    enabled: detailsEnabled && prNumber != null,
    staleTime: PR_CONVERSATION_POLL_MS,
    refetchOnWindowFocus: false,
    refetchInterval: PR_CONVERSATION_POLL_MS,
    retry: prQueryRetry,
  });

  usePrRefusal(cwd, provider.kind, [prDetailQuery, checksQuery, reviewsQuery, inlineQuery]);

  const branchInfoQuery = useQuery({
    queryKey: ["pr", "branch-info", workspace.workspace_id, workspace.git_branch] as const,
    queryFn: () => getGitBranchInfo(cwd),
    enabled: !initialLoading && !hasPr,
    staleTime: 10_000,
  });

  const pr: PullRequestInfo | null = prDetailQuery.data ?? justCreated ?? null;
  const checks: CheckInfo[] = checksQuery.data ?? [];
  const reviews: ReviewComment[] = reviewsQuery.data ?? [];
  const inlineComments: InlineReviewComment[] = inlineQuery.data ?? [];

  const staleAgeMs =
    prDetailQuery.isError && prDetailQuery.dataUpdatedAt > 0
      ? Date.now() - prDetailQuery.dataUpdatedAt
      : null;

  const invalidatePrQueries = useCallback(() => {
    return queryClient.invalidateQueries({
      predicate: (q) =>
        q.queryKey[0] === "pr" &&
        ((q.queryKey[2] === workspace.workspace_id &&
          (q.queryKey[3] === prNumber || q.queryKey[1] === "branch-info")) ||
          (q.queryKey[2] === cwd && q.queryKey[3] === prNumber)),
    });
  }, [queryClient, workspace.workspace_id, cwd, prNumber]);
  const refresh = usePrRefresh(
    cwd,
    JSON.stringify([workspace.workspace_id, prNumber, workspace.git_branch, provider.kind]),
    invalidatePrQueries,
  );

  const openChangesPane = useCallback(() => {
    useUIStore.getState().setRightPanelTab(workspace.workspace_id, "changes");
  }, [workspace.workspace_id]);

  const handlePrCreated = (newPr: PullRequestInfo) => {
    setJustCreated(newPr);
    queryClient.setQueryData(
      ["pr", "detail", workspace.workspace_id, newPr.number],
      newPr,
    );
    setShowCreateForm(false);
    invalidatePrQueries();
    void refreshWorkspacePr(workspace.workspace_id).catch(() => {});
  };

  if (initialLoading) {
    return <ReviewSkeleton />;
  }

  if (ghStatus?.status === "Unsupported" && !ghStatus.hasRemote) {
    return <NoRemoteState onOpenChanges={openChangesPane} onRecheck={recheckAuth} />;
  }

  if (ghStatus?.status === "Unsupported" || repoSupported === false) {
    return (
      <UnsupportedHostState provider={provider} url={workspace.pr_url ?? null} />
    );
  }

  if (ghStatus?.status === "NotInstalled") {
    return <CliMissingState provider={provider} onRecheck={recheckAuth} />;
  }

  if (ghStatus?.status === "NotAuthenticated") {
    return <SignedOutState provider={provider} onRecheck={recheckAuth} />;
  }

  if (hasPr && !pr && prDetailQuery.isError) {
    return (
      <RepoUnreachableState
        repoSlug={repoSlugFromUrl(workspace.pr_url)}
        provider={provider}
        onRetry={refresh}
      />
    );
  }

  if (hasPr && pr) {
    return (
      <ReviewDetail
        pr={pr}
        checks={checks}
        reviews={reviews}
        inlineComments={inlineComments}
        checksLoading={checksQuery.isFetching}
        commentsLoading={reviewsQuery.isFetching || inlineQuery.isFetching}
        cwd={cwd}
        workspaceId={workspace.workspace_id}
        projectRoot={workspace.project_root ?? workspace.cwd}
        provider={provider}
        operations={operations}
        repoSlug={repoSlugFromUrl(pr.url) ?? repoSlugFromUrl(workspace.pr_url)}
        viewerLogin={
          ghStatus?.status === "Authenticated" ? ghStatus.username || null : null
        }
        checkedOutHere={isPrOnCurrentBranch(pr.head_branch, workspace.git_branch)}
        gitBehind={workspace.git_behind ?? 0}
        gitDirtyFiles={workspace.git_changed_files ?? 0}
        staleAgeMs={staleAgeMs}
        onRefresh={invalidatePrQueries}
        onManualRefresh={refresh}
        onOpenChanges={openChangesPane}
      />
    );
  }

  if (hasPr && !pr) {
    return <ReviewSkeleton />;
  }

  if (showCreateForm) {
    return (
      <ScrollArea className="h-full [&_[data-slot=scroll-area-viewport]>div]:!block">
        <CreatePrForm
          cwd={cwd}
          projectRoot={workspace.project_root ?? workspace.cwd}
          branchName={workspace.git_branch}
          defaultBranch={defaultBranch}
          provider={provider}
          onCreated={handlePrCreated}
          onCancel={() => setShowCreateForm(false)}
          onOpenChanges={openChangesPane}
        />
      </ScrollArea>
    );
  }

  if (isBaseBranch) {
    return (
      <ScrollArea className="h-full [&_[data-slot=scroll-area-viewport]>div]:!block">
        <IncomingPrsView
          cwd={cwd}
          baseBranch={defaultBranch!}
          projectRoot={workspace.project_root ?? workspace.cwd}
          providerKind={workspace.provider_kind}
          refreshKey={incomingRefreshKey}
        />
      </ScrollArea>
    );
  }

  const pushed = branchInfoQuery.data?.has_upstream ?? false;
  const dirtyFiles = workspace.git_changed_files ?? 0;

  return (
    <ScrollArea className="h-full [&_[data-slot=scroll-area-viewport]>div]:!block">
      {pushed ? (
        <NoPullRequestState
          branch={workspace.git_branch}
          baseBranch={defaultBranch ?? "main"}
          commitsAhead={workspace.git_ahead ?? 0}
          provider={provider}
          onCreate={() => setShowCreateForm(true)}
          onViewCommits={openChangesPane}
        />
      ) : (
        <BranchLocalOnlyState
          changedFiles={dirtyFiles}
          pushOnly={dirtyFiles === 0}
          pushing={pushing}
          onOpenChanges={openChangesPane}
          onCommitAndPush={() => {
            if (dirtyFiles > 0) {
              openChangesPane();
              return;
            }
            if (pushing) return;
            setPushing(true);
            gitPushChanges(cwd, true)
              .then(() => {
                toast.success("Branch pushed");
                invalidatePrQueries();
                void branchInfoQuery.refetch();
              })
              .catch((err) => toast.failure("Couldn't push the branch", err))
              .finally(() => setPushing(false));
          }}
        />
      )}
    </ScrollArea>
  );
}

export { ReviewThreads, repoSlugFromUrl };
