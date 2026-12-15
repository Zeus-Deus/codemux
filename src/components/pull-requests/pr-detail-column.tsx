import { useCallback, useMemo } from "react";
import { useQuery, useQueryClient, type QueryStatus } from "@tanstack/react-query";

import { Skeleton } from "@/components/ui/skeleton";
import {
  getGithubPrByPath,
  getPrInlineComments,
  getPrReviewComments,
  getPullRequestChecks,
} from "@/tauri/commands";
import { resolveProvider } from "@/lib/source-control";
import { fetchProviderAuth } from "@/lib/provider-auth";
import type { PrRow } from "@/lib/pr-overview";
import type { CheckInfo } from "@/tauri/types";
import { ReviewDetail } from "@/components/workspace/review/review-detail";
import { usePrRefresh } from "@/components/workspace/review/use-pr-refresh";
import { RepoUnreachableState } from "@/components/workspace/review/review-empty-states";
import { usePrPollingActive } from "@/hooks/use-pr-polling-active";
import {
  checksAreSettled,
  PR_PENDING_POLL_MS,
  PR_SETTLED_POLL_MS,
  PR_CONVERSATION_POLL_MS,
} from "@/lib/pr-polling";
import {
  budgetApplies,
  prQueryRetry,
  usePrRefusal,
  useRateLimitPause,
} from "@/lib/pr-rate-limit";

export { checksAreSettled, EMPTY_CHECKS_GRACE_MS } from "@/lib/pr-polling";
export { newestRefusalAt } from "@/lib/pr-rate-limit";

export interface PrDetailColumnProps {
  row: PrRow;
  existingWorkspaceId: string | null;
  viewerLogin: string | null;
}

export function PrDetailColumn({
  row,
  existingWorkspaceId,
  viewerLogin,
}: PrDetailColumnProps) {
  const queryClient = useQueryClient();
  const path = row.projectRoot;
  const number = row.number;
  const checksKey = ["pr", "page-checks", path, number] as const;

  const watchingSince = useMemo(() => Date.now(), [path, number]);

  const pollMsFor = (state: { data?: CheckInfo[]; status: QueryStatus } | undefined) =>
    checksAreSettled(state?.data, state?.status === "error", row, Date.now() - watchingSince)
      ? PR_SETTLED_POLL_MS
      : PR_PENDING_POLL_MS;

  const pollingActive = usePrPollingActive();
  const paused = useRateLimitPause() > 0 && budgetApplies(row.providerKind);
  const canFetch = pollingActive && !paused;

  const checksQuery = useQuery({
    queryKey: checksKey,
    queryFn: () => getPullRequestChecks(path, number),
    enabled: canFetch,
    refetchOnWindowFocus: false,
    staleTime: PR_PENDING_POLL_MS,
    refetchInterval: (query) => pollMsFor(query.state),
    retry: prQueryRetry,
  });

  const detailQuery = useQuery({
    queryKey: ["pr", "page-detail", path, number] as const,
    queryFn: () => getGithubPrByPath(path, number),
    enabled: canFetch,
    refetchOnWindowFocus: false,
    staleTime: PR_PENDING_POLL_MS,
    refetchInterval: () => pollMsFor(queryClient.getQueryState<CheckInfo[]>(checksKey)),
    retry: prQueryRetry,
  });

  const reviewsQuery = useQuery({
    queryKey: ["pr", "page-reviews", path, number] as const,
    queryFn: () => getPrReviewComments(path, number),
    enabled: canFetch,
    refetchOnWindowFocus: false,
    staleTime: PR_CONVERSATION_POLL_MS,
    refetchInterval: PR_CONVERSATION_POLL_MS,
    retry: prQueryRetry,
  });

  const opsQuery = useQuery({
    queryKey: ["pr", "page-ops", path] as const,
    queryFn: () => fetchProviderAuth(path, row.providerKind),
    staleTime: 60_000,
  });

  const inlineQuery = useQuery({
    queryKey: ["pr", "page-inline", path, number] as const,
    queryFn: () => getPrInlineComments(path, number),
    enabled: canFetch,
    refetchOnWindowFocus: false,
    staleTime: PR_CONVERSATION_POLL_MS,
    refetchInterval: PR_CONVERSATION_POLL_MS,
    retry: prQueryRetry,
  });

  usePrRefusal(path, row.providerKind, [checksQuery, detailQuery, reviewsQuery, inlineQuery]);

  const invalidatePrQueries = useCallback(() => {
    return queryClient.invalidateQueries({
      predicate: (q) =>
        (q.queryKey[0] === "pr" &&
          q.queryKey[2] === path &&
          q.queryKey[3] === number) ||
        (q.queryKey[0] === "prs" && q.queryKey[2] === path),
    });
  }, [queryClient, path, number]);
  const refresh = usePrRefresh(path, JSON.stringify([number, row.providerKind]), invalidatePrQueries);

  const pr = detailQuery.data ?? null;
  const operations = opsQuery.data?.operations ?? null;

  if (!pr || !operations) {
    if (detailQuery.isError || opsQuery.isError) {
      return (
        <RepoUnreachableState
          repoSlug={row.repo}
          provider={resolveProvider(row.providerKind)}
          onRetry={refresh}
        />
      );
    }
    return (
      <div className="flex flex-col gap-3 p-4" data-testid="pr-detail-skeleton">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-5 w-3/4" />
        <Skeleton className="h-3 w-1/3" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }

  const staleAgeMs =
    detailQuery.isError && detailQuery.dataUpdatedAt > 0
      ? Date.now() - detailQuery.dataUpdatedAt
      : null;

  return (
    <ReviewDetail
      pr={pr}
      checks={checksQuery.data ?? []}
      reviews={reviewsQuery.data ?? []}
      inlineComments={inlineQuery.data ?? []}
      checksLoading={checksQuery.isFetching}
      commentsLoading={reviewsQuery.isFetching || inlineQuery.isFetching}
      cwd={path}
      workspaceId={null}
      projectRoot={path}
      provider={resolveProvider(row.providerKind)}
      operations={operations}
      repoSlug={row.repo}
      viewerLogin={viewerLogin}
      checkedOutHere={false}
      existingWorkspaceId={existingWorkspaceId}
      showCheckout
      gitBehind={0}
      gitDirtyFiles={0}
      staleAgeMs={staleAgeMs}
      onRefresh={invalidatePrQueries}
      onManualRefresh={refresh}
    />
  );
}
