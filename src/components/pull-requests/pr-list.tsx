import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, CircleAlert, Eye, RefreshCw, Search } from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { resolveProvider } from "@/lib/source-control";
import { withTimeFormat } from "@/lib/time-format";
import { shortAge } from "@/components/workspace/review/review-ui";
import {
  applyPlan,
  freezePlan,
  groupRows,
  matchesPrSearch,
  parsePrSearch,
  planOf,
  rowKey,
  GROUP_LABEL,
  type PlanEntry,
  type PrGroup,
  type PrRow as PrRowData,
} from "@/lib/pr-overview";
import type { PrStateFilter, RootFailure } from "@/lib/pr-overview-query";
import { PrRow } from "./pr-row";
import { openProjectFlow } from "@/hooks/use-project-actions";
import { useUIStore } from "@/stores/ui-store";
import { useMobileLayout } from "@/hooks/use-mobile-layout";

const MAX_RENDERED = 200;

const EMPTY_MOVED: Set<string> = new Set();

export function clockTime(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString(
    undefined,
    withTimeFormat({ hour: "2-digit", minute: "2-digit" }),
  );
}

const STATE_LABEL: Record<PrStateFilter, string> = {
  open: "Open",
  closed: "Closed",
  all: "All",
};

export interface PrListProps {
  rows: PrRowData[];
  viewerByRoot: Map<string, string | null>;
  workspaceByBranch: Map<string, string>;
  failures: RootFailure[];
  hostCount: number;
  localOnlyCount?: number;
  updatedAt: number | null;
  carried?: boolean;
  carriedAt?: number | null;
  allRootsFailed?: boolean;
  refreshFailed?: boolean;
  rateLimitedUntil?: number;
  isLoading: boolean;
  selectedKey: string | null;
  stateFilter: PrStateFilter;
  onStateFilter: (state: PrStateFilter) => void;
  onSelect: (row: PrRowData) => void;
  onOpen?: (row: PrRowData) => void;
  onOpenDetail: () => void;
  onRefresh: () => void;
}

export function PrList({
  rows,
  viewerByRoot,
  workspaceByBranch,
  failures,
  hostCount,
  localOnlyCount = 0,
  updatedAt,
  carried = false,
  carriedAt = null,
  allRootsFailed = false,
  refreshFailed = false,
  rateLimitedUntil = 0,
  isLoading,
  selectedKey,
  stateFilter,
  onStateFilter,
  onSelect,
  onOpen = onSelect,
  onOpenDetail,
  onRefresh,
}: PrListProps) {
  const mobile = useMobileLayout();
  const [query, setQuery] = useState("");
  const [watchingChoice, setWatchingChoice] = useState<boolean | null>(null);
  const [listFocused, setListFocused] = useState(false);
  const [pointerInside, setPointerInside] = useState(false);

  const filtered = useMemo(() => {
    const search = parsePrSearch(query);
    return rows.filter((row) => matchesPrSearch(row, search));
  }, [rows, query]);

  const freshGroups = useMemo(
    () => groupRows(filtered, viewerByRoot),
    [filtered, viewerByRoot],
  );
  const freshPlan = useMemo(() => planOf(freshGroups), [freshGroups]);

  const hold = pointerInside || listFocused;
  const snapshot = useRef<PlanEntry[] | null>(null);
  const [applyToken, setApplyToken] = useState(0);

  const { entries, moved } = useMemo(() => {
    if (!hold) return { entries: freshPlan, moved: EMPTY_MOVED };
    return freezePlan(freshPlan, snapshot.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hold, freshPlan, applyToken]);

  useEffect(() => {
    if (!hold) snapshot.current = freshPlan;
  }, [hold, freshPlan]);

  const applyPendingOrder = () => {
    snapshot.current = freshPlan;
    setApplyToken((token) => token + 1);
  };

  const groups = useMemo(() => applyPlan(filtered, entries), [filtered, entries]);

  const byId = (id: PrGroup["id"]) => groups.find((g) => g.id === id)?.rows ?? [];
  const review = byId("review");
  const yours = byId("yours");
  const watching = byId("watching");
  const watchingOpen =
    watchingChoice ?? (review.length === 0 && yours.length === 0 && watching.length > 0);

  const navigable = useMemo(
    () => [...review, ...yours, ...(watchingOpen ? watching : [])].slice(0, MAX_RENDERED),
    [review, yours, watching, watchingOpen],
  );

  const total = filtered.length;
  const hidden = Math.max(0, review.length + yours.length + watching.length - MAX_RENDERED);

  const move = (delta: number) => {
    if (navigable.length === 0) return;
    const current = navigable.findIndex((row) => rowKey(row) === selectedKey);
    const next = Math.min(
      Math.max(current < 0 ? 0 : current + delta, 0),
      navigable.length - 1,
    );
    applyPendingOrder();
    onSelect(navigable[next]);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      move(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      move(-1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      onOpenDetail();
    }
  };

  const select = (row: PrRowData) => {
    applyPendingOrder();
    onOpen(row);
  };

  const renderRow = (row: PrRowData, dense = false) => {
    const key = rowKey(row);
    const branchKey = row.head_branch ? `${row.projectRoot}\0${row.head_branch}` : "";
    return (
      <PrRow
        key={key}
        row={row}
        provider={resolveProvider(row.providerKind)}
        selected={key === selectedKey}
        focused={key === selectedKey && listFocused}
        moved={moved.has(key)}
        existingWorkspaceId={workspaceByBranch.get(branchKey) ?? null}
        dense={dense && !mobile}
        onSelect={() => select(row)}
      />
    );
  };

  const dataAt = carried ? carriedAt : updatedAt;
  const age = dataAt ? shortAge(Date.now() - dataAt) : null;

  const showStaleStrip =
    rateLimitedUntil > 0 || (total > 0 && (allRootsFailed || (carried && refreshFailed)));

  return (
    <div className="flex h-full min-h-0 w-full flex-col" data-testid="pr-list">
      <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        <div className="mx-auto flex w-full max-w-[808px] flex-col px-4 pb-12">
          <div data-pr-filters className="flex flex-wrap items-center gap-2 px-2 pb-1.5 pt-1">
            <label className="flex h-8.5 min-w-0 flex-1 basis-56 items-center gap-2 rounded-md border border-line-strong bg-popover px-2.5 transition-[border-color,box-shadow] duration-100 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/24 focus-within:ring-inset">
              <Search aria-hidden className="size-3.5 shrink-0 text-subtle-foreground" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={mobile ? "Search pull requests" : "Search pull requests, or is:draft ci:failing"}
                type={mobile ? "search" : "text"}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                aria-label="Search pull requests"
                data-testid="pr-search"
                className="min-w-0 flex-1 bg-transparent text-body-sm text-foreground outline-none placeholder:text-subtle-foreground"
              />
            </label>
            <ToggleGroup
              type="single"
              size="sm"
              aria-label="Pull request state"
              data-testid="pr-state-filter"
              value={stateFilter}
              onValueChange={(value) => {
                if (value) onStateFilter(value as PrStateFilter);
              }}
            >
              {(["open", "closed", "all"] as PrStateFilter[]).map((state) => (
                <ToggleGroupItem key={state} value={state}>
                  {STATE_LABEL[state]}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Refresh pull requests"
              aria-busy={isLoading || undefined}
              title="Refresh"
              data-testid="pr-list-refresh"
              disabled={rateLimitedUntil > 0}
              className="text-muted-foreground"
              onClick={() => {
                applyPendingOrder();
                onRefresh();
              }}
            >
              <RefreshCw className={cn("size-3.5", isLoading && "motion-safe:animate-spin")} />
            </Button>
          </div>

          {showStaleStrip && (
            <StaleStrip
              age={age}
              hasRows={total > 0}
              resumesAt={rateLimitedUntil > 0 ? rateLimitedUntil : null}
              onRetry={onRefresh}
            />
          )}

          <div
            role="listbox"
            aria-label="Pull requests"
            tabIndex={0}
            data-testid="pr-list-rows"
            data-held={hold}
            className="flex flex-col rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            onKeyDown={onKeyDown}
            onFocus={() => setListFocused(true)}
            onBlur={() => setListFocused(false)}
            onMouseEnter={() => setPointerInside(true)}
            onMouseLeave={() => setPointerInside(false)}
          >
            {total === 0 ? (
              <EmptyList
                hasRows={rows.length > 0}
                hasHosts={hostCount > 0}
                allLocalOnly={hostCount > 0 && localOnlyCount === hostCount}
                failures={allRootsFailed ? failures : []}
                isLoading={isLoading}
                unanswered={rateLimitedUntil > 0 && allRootsFailed}
                query={query}
                onClearQuery={() => setQuery("")}
              />
            ) : (
              <>
                {review.length > 0 && (
                  <section role="group" aria-labelledby="pr-group-review" className="flex flex-col">
                    <GroupHeader id="review" count={review.length} />
                    {review.map((row) => renderRow(row))}
                  </section>
                )}

                {yours.length > 0 && (
                  <section role="group" aria-labelledby="pr-group-yours" className="flex flex-col">
                    <GroupHeader id="yours" count={yours.length} />
                    {yours.map((row) => renderRow(row))}
                  </section>
                )}

                {watching.length > 0 && (
                  <section className="flex flex-col">
                    <button
                      type="button"
                      data-testid="pr-group-watching-toggle"
                      aria-expanded={watchingOpen}
                      aria-describedby={watchingOpen ? undefined : "pr-group-watching-hint"}
                      onClick={() => setWatchingChoice(!watchingOpen)}
                      className={cn(
                        GROUP_HEADER,
                        "rounded-sm text-left text-subtle-foreground transition-colors duration-100 hover:text-foreground",
                      )}
                    >
                      {watchingOpen ? (
                        <ChevronDown aria-hidden className="size-3.5 shrink-0" />
                      ) : (
                        <ChevronRight aria-hidden className="size-3.5 shrink-0" />
                      )}
                      <span className="shrink-0">{GROUP_LABEL.watching}</span>
                      <span className="shrink-0 font-normal tabular-nums">{watching.length}</span>
                    </button>
                    {watchingOpen ? (
                      watching.map((row) => renderRow(row, true))
                    ) : (
                      <p
                        id="pr-group-watching-hint"
                        className="pl-7 pr-2 text-caption leading-4.5 text-subtle-foreground"
                      >
                        Repositories you have open but aren&apos;t involved in.
                      </p>
                    )}
                  </section>
                )}

                {hidden > 0 && (
                  <p className="px-2 pt-3 text-label text-subtle-foreground">
                    Showing the first {MAX_RENDERED} of {review.length + yours.length + watching.length}.
                    Narrow it with the search field above.
                  </p>
                )}
              </>
            )}
          </div>

          <div className="flex h-10 items-center gap-2.5 px-2 pt-2 text-caption text-subtle-foreground">
            <span className="min-w-0 flex-1 truncate">
              {hostCount} {hostCount === 1 ? "repository" : "repositories"}
              {localOnlyCount > 0 && (
                <span data-testid="pr-list-local-only">
                  {" · "}
                  {localOnlyCount} local-only
                </span>
              )}
              {failures.length > 0 && (
                <>
                  {" · "}
                  <span
                    className="font-medium text-bad"
                    data-testid="pr-list-failures"
                    title={failures.map((f) => `${f.root.name}: ${f.message}`).join("\n")}
                  >
                    {failures.length} unreachable
                  </span>
                </>
              )}
              {age && (
                <>
                  {" · "}
                  <span data-testid="pr-list-age" data-carried={carried}>
                    {carried ? `as of ${age} ago` : `updated ${age} ago`}
                  </span>
                </>
              )}
            </span>
            <Kbd className="shrink-0">↑↓ move · ↵ open</Kbd>
          </div>
        </div>
      </div>
    </div>
  );
}

const GROUP_HEADER =
  "flex w-full items-center gap-1.5 px-2 pb-1 pt-3.5 text-caption font-medium";

function StaleStrip({
  age,
  hasRows,
  resumesAt,
  onRetry,
}: {
  age: string | null;
  hasRows: boolean;
  resumesAt: number | null;
  onRetry: () => void;
}) {
  const headline = resumesAt == null ? "The latest refresh failed" : "Rate limit reached";
  const showing = !hasRows
    ? null
    : age
      ? `showing the list from ${age} ago`
      : "showing the last list loaded";
  const resuming = resumesAt == null ? null : `resuming at ${clockTime(resumesAt)}`;
  const rest = [showing, resuming].filter(Boolean).join(", ");
  const sentence = rest ? `${headline} · ${rest}` : headline;
  return (
    <div
      role="status"
      data-testid="pr-stale-strip"
      className="flex shrink-0 flex-wrap items-center gap-2.5 px-2 py-2"
    >
      <CircleAlert aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-[11rem] flex-1 text-body-sm leading-snug text-foreground">
        {sentence}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="pr-stale-retry"
        disabled={resumesAt != null}
        onClick={onRetry}
      >
        Retry
      </Button>
    </div>
  );
}

function GroupHeader({ id, count }: { id: "review" | "yours"; count: number }) {
  const review = id === "review";
  return (
    <div
      className={cn(GROUP_HEADER, review ? "font-semibold text-needs-you" : "text-subtle-foreground")}
      data-testid={`pr-group-${id}`}
    >
      {review && <Eye aria-hidden className="size-3.5 shrink-0" />}
      <h2 id={`pr-group-${id}`} className="shrink-0">
        {GROUP_LABEL[id]}
      </h2>
      <span className="shrink-0 font-normal tabular-nums text-subtle-foreground">{count}</span>
    </div>
  );
}

const AUTH_ERROR = /\b(?:un|re)?auth(?:enticat|oriz)|log ?in|sign(ed)? ?in|credential|token|\b401\b/i;

function EmptyList({
  hasRows,
  hasHosts,
  allLocalOnly,
  failures,
  isLoading,
  unanswered,
  query,
  onClearQuery,
}: {
  hasRows: boolean;
  hasHosts: boolean;
  allLocalOnly: boolean;
  failures: RootFailure[];
  isLoading: boolean;
  unanswered: boolean;
  query: string;
  onClearQuery: () => void;
}) {
  if (query.trim() && hasRows) {
    return (
      <div className="flex flex-col items-start gap-2 px-2 py-8">
        <p className="text-body font-medium text-foreground">Nothing matches that search.</p>
        <p className={"max-w-xl text-body-sm leading-relaxed text-muted-foreground"}>
          Tokens are <span className="font-mono">is:draft</span>,{" "}
          <span className="font-mono">ci:failing</span> and{" "}
          <span className="font-mono">author:name</span>; everything else is title text.
        </p>
        <Button type="button" variant="outline" size="sm" className="mt-1" onClick={onClearQuery}>
          Clear the search
        </Button>
      </div>
    );
  }

  if (!hasHosts) {
    return (
      <div className="flex flex-col items-start gap-2 px-2 py-8">
        <p className="text-body font-medium text-foreground">No projects open.</p>
        <p className={"max-w-xl text-body-sm leading-relaxed text-muted-foreground"}>
          This page lists pull requests across the projects you have open. Open one and
          its repository shows up here.
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-1"
          onClick={() => void openProjectFlow().catch(console.error)}
        >
          Open project
        </Button>
      </div>
    );
  }

  if (unanswered) {
    return (
      <div className="flex flex-col items-start gap-2 px-2 py-8" data-testid="pr-list-unanswered">
        <p className="text-body font-medium text-foreground">Nothing to show yet.</p>
        <p className={"max-w-xl text-body-sm leading-relaxed text-muted-foreground"}>
          The host is refusing requests until the account&apos;s API budget refills, so this
          page has not been able to ask what is open. It tries again on its own.
        </p>
      </div>
    );
  }

  if (allLocalOnly) {
    return (
      <div className="flex flex-col items-start gap-2 px-2 py-8" data-testid="pr-list-local-only-empty">
        <p className="text-body font-medium text-foreground">No repositories with a remote.</p>
        <p className={"max-w-xl text-body-sm leading-relaxed text-muted-foreground"}>
          The projects you have open live only on this machine. Add a remote to one and its
          pull requests show up here.
        </p>
      </div>
    );
  }

  if (failures.length > 0) {
    const signedOut = failures.some((f) => AUTH_ERROR.test(f.message));
    return (
      <div className="flex flex-col items-start gap-2 px-2 py-8" data-testid="pr-list-all-failed">
        <p className="text-body font-medium text-foreground">
          Couldn&apos;t list pull requests for {failures.length}{" "}
          {failures.length === 1 ? "repository" : "repositories"}.
        </p>
        <ul className={"flex max-w-xl flex-col gap-1 text-body-sm leading-relaxed text-muted-foreground"}>
          {failures.map((f) => (
            <li key={f.root.path} className="break-words">
              <span className="text-foreground">{f.root.name}</span>: {f.message}
            </li>
          ))}
        </ul>
        {signedOut && (
          <p className={"max-w-xl text-body-sm leading-relaxed text-muted-foreground"}>
            Check that the host CLI is signed in under Settings ▸ Source control.
          </p>
        )}
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="flex flex-col items-start gap-2 px-2 py-8" data-testid="pr-list-first-load">
        <p className="text-body font-medium text-foreground">Looking for pull requests…</p>
        <p className={"max-w-xl text-body-sm leading-relaxed text-muted-foreground"}>
          Asking each repository you have open. Rows appear as they answer.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-start gap-2 px-2 py-8">
      <p className="text-body font-medium text-foreground">No open pull requests.</p>
      <p className={"max-w-xl text-body-sm leading-relaxed text-muted-foreground"}>
        Nothing is open on the repositories that answered.
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="mt-1"
        onClick={() => useUIStore.getState().setShowSettings(true, "source_control")}
      >
        Open Source control settings
      </Button>
    </div>
  );
}
