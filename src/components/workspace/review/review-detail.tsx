import { isRemoteClient } from "@/components/remote/is-remote-client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { usePrPollingActive } from "@/hooks/use-pr-polling-active";
import { budgetApplies, prQueryRetry, usePrRefusal, useRateLimitPause } from "@/lib/pr-rate-limit";
import { PR_CONVERSATION_POLL_MS } from "@/lib/pr-polling";
import { openUrl } from "@tauri-apps/plugin-opener";
import { toast } from "@/lib/toast";
import { copyToClipboard } from "@/lib/clipboard";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  checkoutDefaultBranchInWorkspace,
  closePullRequest,
  getPrReviewDiff,
  getPrReviewThreads,
  getPrTimeline,
  gitPullChanges,
  gitStashPush,
  mergePullRequest,
  readFile,
  reopenPullRequest,
  replyToPrThread,
  setPrReady,
  setPrThreadResolved,
  submitPrReview,
  submitPrReviewWithComments,
  writeFile,
} from "@/tauri/commands";
import type {
  CheckInfo,
  InlineReviewComment,
  PrReviewThread,
  ProviderOperations,
  PullRequestInfo,
  ReviewComment,
} from "@/tauri/types";
import {
  prRefKey,
  selectRunsForPr,
  usePrAgentRunsStore,
} from "@/stores/pr-agent-runs-store";
import { buildTimeline, type TimelineFilter } from "@/lib/pr-timeline";
import { providerRef, type ProviderPresentation } from "@/lib/source-control";
import {
  findWorkspaceForBranch,
  handOffToAgent,
  type HandoffRequest,
  type ReviewThreadTask,
} from "@/lib/pr-agent-handoff";
import { checkOutPr } from "@/lib/pr-checkout";
import { indexDiffRows } from "@/lib/pr-anchor";
import { joinPath } from "@/lib/pr-draft";
import { applySuggestion, hasSuggestion, originalLines } from "@/lib/pr-suggestion";
import { ReviewHeader } from "./review-header";
import { ReviewTabStrip, type ReviewTab } from "./review-tab-strip";
import { ReviewChecks } from "./review-checks";
import { ReviewReviewers } from "./review-reviewers";
import { ReviewDescription } from "./review-description";
import {
  ReviewThreads,
  type JumpToLine,
  type SuggestionResolver,
} from "./review-threads";
import {
  ReviewActionBar,
  type ActionBarState,
  type PendingWork,
} from "./review-action-bar";
import { MergeSheet, type MergeRequestPayload } from "./merge-sheet";
import {
  ReviewDriftNotice,
  mostSevere,
  type DriftNotice,
} from "./review-drift-notice";
import {
  checkState,
  plural,
  relativeAge,
  shortAge,
} from "./review-ui";
import { ReviewCodeTab, type CodeTabIntent } from "./review-code-tab";
import { ReviewTimeline, TimelineFilterPicker } from "./review-timeline";
import { UnsupportedHostState } from "./review-empty-states";
import { ReviewDraftFooter } from "./review-draft-footer";
import { ReviewSubmitSheet } from "./review-submit-sheet";
import {
  clearLineDrafts,
  clearReviewDraft,
  draftKey as makeDraftKey,
  getLastVerdict,
  getMergeStrategy,
  getReviewDraft,
  putDiffSnapshot,
  reanchorLineDrafts,
  setMergeStrategy,
  submitBlockedReason,
  useLineDrafts,
} from "./pr-drafts";


/**
 * Head-SHA history, so a force-push can be noticed at all.
 *
 * Module-level rather than component state because the panel unmounts
 * whenever the pane deck switches tabs, and a force-push that happened
 * while you were reading the Files pane is exactly the one you need to
 * be told about when you come back.
 */
const headOidSeen = new Map<string, { oid: string; changedAt: number | null }>();

/** Reset force-push tracking — for tests only. */
export function _resetHeadOidTracking(): void {
  headOidSeen.clear();
}

/**
 * Record the head we are looking at, and say when it last moved.
 *
 * Called from an effect, never during render: it writes module state and
 * reads the clock, and doing either while rendering makes the same
 * render produce different answers on a replay.
 */
function noteHeadOid(key: string, oid: string | null, merged: boolean): number | null {
  if (!oid) return null;
  const prev = headOidSeen.get(key);
  if (!prev) {
    headOidSeen.set(key, { oid, changedAt: null });
    return null;
  }
  if (prev.oid === oid) return prev.changedAt;
  // A merge rewrites the head too; that is not a force-push and has its
  // own, louder notice.
  const changedAt = merged ? null : Date.now();
  headOidSeen.set(key, { oid, changedAt });
  return changedAt;
}

/**
 * The force-push notice has been acted on; stop raising it.
 *
 * It used to be cleared only by a merge, so one force-push pinned
 * "Force-pushed 3h ago" to the panel for the rest of the session — long
 * after the notes had been re-anchored and there was nothing left to do
 * about it. A notice with nothing left to say is not information, it is
 * a permanent occupant of the one slot the surface has.
 */
function clearHeadOidChange(key: string): void {
  const prev = headOidSeen.get(key);
  if (prev?.changedAt != null) headOidSeen.set(key, { oid: prev.oid, changedAt: null });
}

export interface ReviewDetailProps {
  pr: PullRequestInfo;
  checks: CheckInfo[];
  reviews: ReviewComment[];
  inlineComments: InlineReviewComment[];
  checksLoading: boolean;
  commentsLoading: boolean;
  cwd: string;
  /**
   * The workspace this detail is being read *in*, when there is one.
   *
   * Null on the Pull Requests page: a pull request there belongs to a
   * project, not to a workspace, and everything workspace-shaped below
   * (draft scope, "switch to main", the handoff's you-are-already-here
   * route) reads that null as "no workspace to act in" rather than
   * pretending one exists.
   */
  workspaceId: string | null;
  /** Repository root — where an agent handoff would cut a worktree. */
  projectRoot: string;
  provider: ProviderPresentation;
  /**
   * What may be *done* on this checkout, declared by the backend adapter.
   *
   * Every write control below renders from this rather than from
   * `provider.kind`: a control whose operation is undeclared is never
   * drawn, so there is no disabled button anyone has to explain and no
   * request that can reach a host which would refuse it.
   */
  operations: ProviderOperations;
  repoSlug: string | null;
  /** Authenticated account, for author-vs-reviewer. Null ⇒ reviewer. */
  viewerLogin: string | null;
  checkedOutHere: boolean;
  /**
   * A *different* workspace standing on this PR's head branch, if any.
   * Resolved by the parent, which already subscribes to the workspace
   * list, so this component never scans it per render.
   */
  existingWorkspaceId?: string | null;
  /** Offer the branch controls in the header. The panel leaves this
   *  off: it is already standing in the branch. */
  showCheckout?: boolean;
  /** Commits on the remote this worktree doesn't have. */
  gitBehind: number;
  /** Uncommitted files here — decides whether Pull may be offered. */
  gitDirtyFiles: number;
  /** Age of the newest good data when polls are failing; null when the
   *  polls are healthy. Content is never blanked either way. */
  staleAgeMs: number | null;
  onRefresh: () => void;
  /** Explicit refresh clears native successful reads first. Mutations
   * use onRefresh because the host already invalidates after writes. */
  onManualRefresh?: () => void;
  /** Absent on surfaces with no Changes pane to open. */
  onOpenChanges?: () => void;
}

const NO_THREADS: PrReviewThread[] = [];

/**
 * The PR detail surface.
 *
 * This is the whole component the Pull Requests page will render in its
 * detail column at a wider measure — it takes no panel-specific props
 * and lays itself out in a column, so widening it is a container
 * decision rather than a fork.
 */
export function ReviewDetail(props: ReviewDetailProps) {
  const {
    pr,
    checks,
    reviews,
    inlineComments,
    checksLoading,
    commentsLoading,
    cwd,
    workspaceId,
    projectRoot,
    provider,
    operations,
    repoSlug,
    viewerLogin,
    checkedOutHere,
    existingWorkspaceId,
    showCheckout = false,
    gitBehind,
    gitDirtyFiles,
    staleAgeMs,
    onRefresh,
    onManualRefresh = onRefresh,
    onOpenChanges,
  } = props;

  // Drafts are scoped to the surface writing them. Without a workspace
  // the project root is that scope, which keeps the page's half-written
  // review separate from the panel's on the same PR — two places to
  // type, two drafts, neither overwriting the other (binding rule 4).
  const key = makeDraftKey(workspaceId ?? `page:${projectRoot}`, pr.number);
  const mobile = useMobileLayout();
  // Provider operations describe the forge. A paired browser also has
  // narrower desktop permissions for changing PR state and the checkout.
  const remote = isRemoteClient();
  const canChangeState = operations.draft_ready_close_reopen && !remote;
  const scrollArea = useRef<HTMLDivElement>(null);
  const [activeTab, setActiveTab] = useState("summary");
  const [mergeSheetOpen, setMergeSheetOpen] = useState(false);
  const [merging, setMerging] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [inFlight, setInFlight] = useState<PendingWork | null>(null);
  // The state above lags a render behind a double-click; this does not.
  const inFlightRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [strategy, setStrategy] = useState(() => getMergeStrategy());
  const [submitSheetOpen, setSubmitSheetOpen] = useState(false);
  const [codeIntent, setCodeIntent] = useState<CodeTabIntent | null>(null);
  const lineDrafts = useLineDrafts(key);

  const merged = pr.state.toUpperCase() === "MERGED";
  const closed = pr.state.toUpperCase() === "CLOSED";
  const readOnly = merged || closed;

  const isAuthor =
    !!viewerLogin &&
    !!pr.author &&
    viewerLogin.toLowerCase() === pr.author.toLowerCase();

  // Read from the module map on mount so a force-push noticed while you
  // were on another pane is still there when you come back, then kept in
  // state — the recording itself is a side effect and belongs in an
  // effect, not in the middle of a render.
  const [forcePushedAt, setForcePushedAt] = useState<number | null>(
    () => headOidSeen.get(key)?.changedAt ?? null,
  );

  useEffect(() => {
    setForcePushedAt(noteHeadOid(key, pr.head_ref_oid, merged));
  }, [key, pr.head_ref_oid, merged]);

  const acknowledgeForcePush = useCallback(() => {
    clearHeadOidChange(key);
    setForcePushedAt(null);
  }, [key]);

  const pollingActive = usePrPollingActive();
  const paused = useRateLimitPause() > 0 && budgetApplies(provider.kind);
  const canFetch = pollingActive && !paused;

  // ── Review threads ──
  //
  // Like the other conversation queries — a reply is not something
  // you sit and watch arrive. Gated on `list_read` rather than on the
  // two thread *write* operations, because reading who said what is
  // reading: a host that serves threads but declares neither write shows
  // them, without a composer or a Resolve button. A host that declares
  // nothing never reaches this component at all.
  const threadsQuery = useQuery({
    queryKey: ["pr", "review-threads", cwd, pr.number] as const,
    queryFn: () => getPrReviewThreads(cwd, pr.number),
    enabled: canFetch && operations.list_read,
    refetchOnWindowFocus: false,
    staleTime: PR_CONVERSATION_POLL_MS,
    refetchInterval: PR_CONVERSATION_POLL_MS,
    retry: prQueryRetry,
  });

  // Stale and labelled beats blank: a failed refetch keeps the threads
  // that are on screen (react-query holds the last good data), and the
  // notice slot already says how old the surface's data is.
  const threads: PrReviewThread[] = threadsQuery.data ?? NO_THREADS;

  // ── The diff ──
  //
  // Fetched for the Code tab, and also whenever notes are pending even
  // if you're reading Summary: a force-push has to be able to tell you
  // how many of your notes stopped matching without you going looking.
  // Keyed AND fetched against the head SHA. Native rejects a changed head
  // before/after fetching: concurrent detail refreshes must never put a
  // new patch into an old-head cache entry or re-anchor notes against it.
  //
  // A suggestion is shown as a change against the lines it replaces, and
  // those lines come from the diff — so a thread carrying one is a reason
  // to fetch it even on Summary.
  const threadsHaveSuggestions = useMemo(
    () => threads.some((t) => t.comments.some((c) => hasSuggestion(c.body))),
    [threads],
  );

  const needsDiff = activeTab === "code" || lineDrafts.length > 0 || threadsHaveSuggestions;
  const diffQuery = useQuery({
    queryKey: ["pr", "review-diff", cwd, pr.number, pr.head_ref_oid],
    queryFn: () => getPrReviewDiff(cwd, pr.number, pr.head_ref_oid),
    enabled: canFetch && needsDiff,
    refetchOnWindowFocus: false,
    retry: prQueryRetry,
    staleTime: 60_000,
  });
  const diffText = diffQuery.data ?? "";

  useEffect(() => {
    if (!diffText || !pr.head_ref_oid) return;
    // Snapshot first: once the notes are re-anchored, the diff they were
    // written against is the only record of what the author saw, and a
    // force-pushed commit is not guaranteed to be fetchable later.
    putDiffSnapshot(key, pr.head_ref_oid, diffText);
    reanchorLineDrafts(key, diffText, pr.head_ref_oid);
  }, [diffText, pr.head_ref_oid, key]);

  // ── Suggestions ──
  //
  // Applied only where this branch is checked out, and only on the new
  // side: that is the file a suggestion edits. Anywhere else the change
  // is still shown, and the thread's Send to agent still hands it over.
  const anchorIndex = useMemo(() => indexDiffRows(diffText), [diffText]);
  const canApplySuggestions = checkedOutHere && !readOnly;
  // Kept up here, not in the suggestion block: folding a thread in Code
  // remounts its comments, and a block that forgot it was applied would
  // offer Apply again, then fail the match check on the second click.
  const appliedSuggestions = useRef(new Set<string>());
  const suggestionTargetFor = useCallback<SuggestionResolver>(
    ({ path, side, start, end }) => {
      const original = originalLines(anchorIndex, path, side, start, end);
      const applicable = canApplySuggestions && side === "RIGHT" && original != null;
      const appliedKey = (replacement: string[]) =>
        [cwd, pr.number, path, start, end, replacement.join("\n")].join("\u0000");
      return {
        start,
        original,
        isApplied: (replacement) => appliedSuggestions.current.has(appliedKey(replacement)),
        onApply: applicable
          ? async (replacement: string[]) => {
              const file = joinPath(cwd, path);
              const text = await readFile(file);
              await writeFile(file, applySuggestion(text, start, end, original, replacement));
              appliedSuggestions.current.add(appliedKey(replacement));
              toast.success(`Applied to ${path}`);
            }
          : undefined,
      };
    },
    [anchorIndex, canApplySuggestions, cwd, pr.number],
  );

  const unanchoredCount = lineDrafts.filter((d) => d.status === "unanchored").length;
  const blockedSubmitReason = submitBlockedReason(lineDrafts, pr.head_ref_oid);

  // The force-push notice exists to get lost notes re-anchored. Once the
  // last one has found a line again it has nothing left to say, so it
  // stands down by itself rather than waiting for a merge.
  //
  // "The last one" has to mean this pull request's. This component is not
  // keyed by PR, so the flag below would otherwise survive the switch:
  // leaving A with notes unanchored and selecting B, which has none,
  // reads as "they were all just re-anchored" and dismisses a notice for
  // B that nobody has seen yet. The key it was raised under is therefore
  // part of the flag.
  const hadUnanchored = useRef<string | null>(null);
  useEffect(() => {
    if (unanchoredCount > 0) {
      hadUnanchored.current = key;
      return;
    }
    if (hadUnanchored.current !== key) {
      // A different pull request's business, or nothing to acknowledge.
      hadUnanchored.current = null;
      return;
    }
    hadUnanchored.current = null;
    acknowledgeForcePush();
  }, [key, unanchoredCount, acknowledgeForcePush]);

  // ── The timeline ──
  //
  // Like the other conversation queries: history is not something
  // you sit and watch change. Fetched only while the tab is open — the
  // rail is the only thing that reads it, and a poll for a tab nobody is
  // looking at is a request per PR per half-minute for nothing.
  const timelineEnabled = activeTab === "timeline" && operations.timeline;
  const timelineQuery = useQuery({
    queryKey: ["pr", "timeline", cwd, pr.number] as const,
    queryFn: () => getPrTimeline(cwd, pr.number),
    enabled: canFetch && timelineEnabled,
    refetchOnWindowFocus: false,
    staleTime: PR_CONVERSATION_POLL_MS,
    refetchInterval: PR_CONVERSATION_POLL_MS,
    retry: prQueryRetry,
  });

  usePrRefusal(cwd, provider.kind, [diffQuery, timelineQuery, threadsQuery]);


  const replyToThread = useCallback(
    async (thread: PrReviewThread, body: string) => {
      await replyToPrThread(
        cwd,
        pr.number,
        thread.id,
        // GitHub addresses the reply to the thread's first comment;
        // GitLab addresses the discussion and ignores this.
        thread.comments[0]?.database_id ?? null,
        body,
      );
      // Only after the host has taken it: the composer clears on this
      // promise resolving and on nothing else (binding rule 4).
      await threadsQuery.refetch();
    },
    [cwd, pr.number, threadsQuery],
  );

  const setThreadResolved = useCallback(
    async (thread: PrReviewThread, resolved: boolean) => {
      await setPrThreadResolved(cwd, pr.number, thread.id, resolved);
      await threadsQuery.refetch();
    },
    [cwd, pr.number, threadsQuery],
  );

  // Local agent runs for this PR. Subscribed to the store rather than
  // read once, so a handoff started from the Summary tab shows up on the
  // rail without a refetch — there is nothing to fetch, it is local.
  const allRuns = usePrAgentRunsStore((s) => s.runs);
  const prRef = prRefKey(repoSlug, pr.number);
  const agentRuns = useMemo(
    () => selectRunsForPr(allRuns, { prRef, projectRoot, prNumber: pr.number }),
    [allRuns, prRef, projectRoot, pr.number],
  );

  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>("everything");

  const timelineEntries = useMemo(
    () =>
      buildTimeline({
        pr,
        events: timelineQuery.data ?? [],
        runs: agentRuns,
        // The live checks query, not the timeline payload — the last row
        // is a fact about now.
        checks,
        filter: timelineFilter,
      }),
    [pr, timelineQuery.data, agentRuns, checks, timelineFilter],
  );

  const timelineStaleAgeMs =
    timelineQuery.isError && timelineQuery.dataUpdatedAt > 0
      ? Date.now() - timelineQuery.dataUpdatedAt
      : null;

  const openCodeTab = useCallback((kind: "repin" | "old-diff") => {
    setActiveTab("code");
    setCodeIntent({ kind, nonce: Date.now() });
  }, []);

  const jumpToLine = useCallback<JumpToLine>((path, side, line) => {
    setActiveTab("code");
    setCodeIntent({ kind: "focus", path, side, line, nonce: Date.now() });
  }, []);

  // Dropped once the Code tab has acted on it: that tab remounts on
  // every visit (and per PR), and a kept intent would replay the old
  // jump each time.
  const clearCodeIntent = useCallback((nonce: number) => {
    setCodeIntent((current) => (current?.nonce === nonce ? null : current));
  }, []);

  // ── Check arithmetic, shared by the bar sentence and the rail ──
  const { passedCount, failedCount, runningCount } = useMemo(() => {
    let passed = 0;
    let failed = 0;
    let running = 0;
    for (const check of checks) {
      const state = checkState(check.conclusion, check.status);
      if (state === "pass") passed++;
      else if (state === "fail") failed++;
      else if (state === "running") running++;
    }
    return { passedCount: passed, failedCount: failed, runningCount: running };
  }, [checks]);

  const approvals = pr.latest_reviews.filter((r) => r.state === "APPROVED").length;
  const baseBranch = pr.base_branch ?? "main";
  const conflicted =
    pr.mergeable === "CONFLICTING" || pr.merge_state_status === "DIRTY";

  /** The blocking condition, in words. Null when nothing blocks. */
  const blockedReason = useMemo((): string | null => {
    if (conflicted) return `Conflicts with ${baseBranch}`;
    if (failedCount > 0) return `${plural(failedCount, "check")} failed`;
    if (runningCount > 0) return `${plural(runningCount, "check")} still running`;
    if (pr.review_decision === "CHANGES_REQUESTED") return "Changes requested";
    if (pr.review_decision === "REVIEW_REQUIRED" || pr.merge_state_status === "BLOCKED")
      return "Needs one approval";
    return null;
  }, [
    conflicted,
    baseBranch,
    failedCount,
    runningCount,
    pr.review_decision,
    pr.merge_state_status,
  ]);

  const barState: ActionBarState = readOnly
    ? "record"
    : !isAuthor
      ? "reviewer"
      : pr.is_draft
        ? "author-draft"
        : blockedReason
          ? "author-blocked"
          : "author-green";

  const greenSentence = [
    passedCount > 0 ? `${plural(passedCount, "check")} passed` : null,
    approvals > 0 ? plural(approvals, "approval") : null,
    "no conflicts",
  ]
    .filter(Boolean)
    .join(" · ");

  const barSentence = readOnly
    ? merged
      ? `Merged${pr.merged_by ? ` by ${pr.merged_by}` : ""} — this ${provider.noun} is a record now.`
      : `Closed without merging.`
    : blockedReason ?? greenSentence;

  // ── Mutations ──

  const runSubmit = useCallback(
    async (event: string, body: string) => {
      setSubmitting(true);
      setSubmitError(null);
      try {
        await submitPrReview(cwd, pr.number, event, body);
        // Only a successful send clears the text.
        clearReviewDraft(key);
        onRefresh();
        toast.success(
          event === "approve"
            ? "Approved"
            : event === "request-changes"
              ? "Changes requested"
              : "Comment posted",
        );
      } catch (err) {
        // The text stays exactly where it was; the notice offers Retry.
        setSubmitError(String(err));
      } finally {
        setSubmitting(false);
      }
    },
    [cwd, pr.number, key, onRefresh],
  );

  /** What the last submit tried to send, so Retry sends the same thing. */
  const lastSubmit = useRef<{ verdict: string; body: string } | null>(null);

  /**
   * The pending review, sent whole.
   *
   * One request carrying the verdict, the overall body and every line
   * note — GitHub creates all of them or none of them, so there is no
   * state where the author sees half a review. The anchors were checked
   * against the current diff before this ran; if one still fails, the
   * drafts survive and the notice offers Retry.
   */
  const submitWithNotes = useCallback(
    async (verdict: string, body: string) => {
      lastSubmit.current = { verdict, body };
      setSubmitting(true);
      setSubmitError(null);
      try {
        await submitPrReviewWithComments(
          cwd,
          pr.number,
          verdict,
          body,
          lineDrafts.map((d) => ({
            file: d.path,
            body: d.body,
            side: d.side,
            line: d.line,
            start_line: d.startLine,
          })),
          pr.head_ref_oid ?? "",
        );
        clearLineDrafts(key);
        clearReviewDraft(key);
        setSubmitSheetOpen(false);
        onRefresh();
        toast.success(
          verdict === "approve"
            ? "Approved"
            : verdict === "request-changes"
              ? "Changes requested"
              : "Review sent",
        );
      } catch (err) {
        // Nothing was created host-side, and nothing is dropped here.
        setSubmitSheetOpen(false);
        setSubmitError(String(err));
      } finally {
        setSubmitting(false);
      }
    },
    [cwd, pr.number, pr.head_ref_oid, lineDrafts, key, onRefresh],
  );

  const confirmMerge = useCallback(
    async (payload: MergeRequestPayload) => {
      setMerging(true);
      setMergeError(null);
      try {
        await mergePullRequest(
          cwd,
          pr.number,
          payload.method,
          payload.deleteBranch,
          payload.commitTitle,
          payload.commitBody,
        );
        setMergeSheetOpen(false);
        onRefresh();
        toast.success(`Merged #${pr.number}`);
      } catch (err) {
        // The sheet stays open with the refusal in it, so the fix (or
        // Cancel) is decided with the reason still on screen.
        setMergeError(String(err));
      } finally {
        setMerging(false);
      }
    },
    [cwd, pr.number, onRefresh],
  );

  /**
   * Run one request with its button showing progress.
   *
   * A second click while one is in flight is dropped: these requests
   * (ready, close, pull) are not idempotent from the user's side, and a
   * duplicate either errors or does the thing twice.
   */
  const track = useCallback(
    async (work: PendingWork, failTitle: string, run: () => Promise<void>) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      setInFlight(work);
      try {
        await run();
      } catch (err) {
        toast.failure(failTitle, err);
      } finally {
        inFlightRef.current = false;
        setInFlight(null);
      }
    },
    [],
  );

  const markReady = useCallback(
    () =>
      track("ready", "Couldn't mark it ready for review", async () => {
        await setPrReady(cwd, pr.number, true);
        onRefresh();
        toast.success("Marked ready for review");
      }),
    [track, cwd, pr.number, onRefresh],
  );

  const closePr = useCallback(
    () =>
      track("close", "Couldn't close the pull request", async () => {
        await closePullRequest(cwd, pr.number);
        onRefresh();
        toast.success(`Closed #${pr.number}`);
      }),
    [track, cwd, pr.number, onRefresh],
  );

  const reopenPr = useCallback(
    () =>
      track("reopen", "Couldn't reopen the pull request", async () => {
        await reopenPullRequest(cwd, pr.number);
        onRefresh();
        toast.success(`Reopened #${pr.number}`);
      }),
    [track, cwd, pr.number, onRefresh],
  );

  const switchToDefaultBranch = useCallback(async () => {
    if (!workspaceId) return;
    try {
      const branch = await checkoutDefaultBranchInWorkspace(workspaceId);
      toast.success(`Switched to ${branch}`);
    } catch (err) {
      toast.failure("Couldn't switch to the default branch", err);
    }
  }, [workspaceId]);

  const pull = useCallback(
    () =>
      track("pull", "Couldn't pull", async () => {
        await gitPullChanges(cwd);
        onRefresh();
        toast.success("Pulled");
      }),
    [track, cwd, onRefresh],
  );

  const stashAndPull = useCallback(
    () =>
      track("stash-pull", "Couldn't stash and pull", async () => {
        await gitStashPush(cwd, false);
        await gitPullChanges(cwd);
        onRefresh();
        toast.success("Stashed and pulled");
      }),
    [track, cwd, onRefresh],
  );

  const copyDraft = useCallback(
    async (label: string) => {
      const text = getReviewDraft(key);
      if (!text) {
        toast.info("Nothing typed to copy");
        return;
      }
      if (await copyToClipboard(text)) toast.success(label);
      else toast.error("Couldn't copy");
    },
    [key],
  );

  const openPrPath = useCallback(
    (suffix: string) => {
      openUrl(`${pr.url}${suffix}`).catch((err) => toast.failure("Couldn't open the link", err));
    },
    [pr.url],
  );

  // ── Agent handoffs ──
  //
  // A failing check, a review comment and a conflict are three ways of
  // saying "someone has to go and do something on this branch". All
  // three go through one helper, which decides whether that means a
  // thread here, a thread in the workspace that already has the branch,
  // or a fresh worktree.

  /** Everything but the task itself — the same for all three buttons. */
  const handoffBase = useMemo(
    (): Omit<HandoffRequest, "task"> => ({
      pr: {
        number: pr.number,
        title: pr.title,
        url: pr.url,
        head_branch: pr.head_branch,
        base_branch: pr.base_branch,
      },
      prRef: `${repoSlug ?? ""}${providerRef(provider, pr.number)}`,
      projectRoot,
      cwd,
      // Standing in the branch is the panel's normal case, and it is
      // the one that needs no worktree at all.
      currentWorkspaceId: checkedOutHere ? workspaceId : null,
      cli: provider.cli,
      providerKind: provider.kind,
    }),
    [
      pr.number,
      pr.title,
      pr.url,
      pr.head_branch,
      pr.base_branch,
      repoSlug,
      provider,
      projectRoot,
      cwd,
      checkedOutHere,
      workspaceId,
    ],
  );

  // A merged or closed PR is a record. Sending an agent to fix its
  // checks would be work with nowhere to land.
  const canHandOff = !readOnly && operations.list_read;

  /**
   * What the button will do *here*, said in the panel's own terms.
   *
   * The canvas caption ("checks out the branch into a worktree, opens a
   * thread") is only true from the pull-requests page. In this panel you
   * are usually already standing in the branch, and promising a worktree
   * that won't be created is the kind of small lie that costs trust in
   * everything else the surface says.
   */
  const handoffCaption = checkedOutHere
    ? "opens a thread in this workspace"
    : pr.head_branch && findWorkspaceForBranch(projectRoot, pr.head_branch)
      ? "opens a thread in the workspace on this branch"
      : "checks out the branch into a worktree, opens a thread";

  const fixCheckWithAgent = useCallback(
    (check: CheckInfo, logExcerpt: string) =>
      handOffToAgent({
        ...handoffBase,
        task: {
          kind: "failing-check",
          checkName: check.name,
          logExcerpt: logExcerpt || null,
          detailUrl: check.detail_url,
        },
      }),
    [handoffBase],
  );

  const sendThreadToAgent = useCallback(
    (task: ReviewThreadTask) => handOffToAgent({ ...handoffBase, task }),
    [handoffBase],
  );

  const resolveConflictsWithAgent = useCallback(
    () => handOffToAgent({ ...handoffBase, task: { kind: "conflicts" } }),
    [handoffBase],
  );

  // ── Drift ──

  const notice = useMemo((): DriftNotice | null => {
    const pending = getReviewDraft(key) || lineDrafts.length > 0;
    const candidates: DriftNotice[] = [];

    if (merged) {
      candidates.push({
        kind: "merged",
        tone: "violet",
        message: (
          <>
            Merged{pr.merged_by ? ` by ${pr.merged_by}` : ""}
            {relativeAge(pr.merged_at) ? ` ${relativeAge(pr.merged_at)}` : ""}
            {pending ? " · your pending notes were kept" : ""}
          </>
        ),
        actions: [
          ...(pending
            ? [{ label: "Copy notes", onClick: () => copyDraft("Notes copied") }]
            : []),
          ...(workspaceId && !remote
            ? [
                {
                  label: `Switch to ${baseBranch}`,
                  onClick: () => void switchToDefaultBranch(),
                  emphasis: "strong" as const,
                },
              ]
            : []),
        ],
      });
    }

    if (closed) {
      candidates.push({
        kind: "closed",
        tone: "warn",
        message: (
          <>
            Closed without merging
            {relativeAge(pr.updated_at) ? ` ${relativeAge(pr.updated_at)}` : ""}
            {pending ? " · your pending notes were kept" : ""}
          </>
        ),
        actions: [
          ...(pending
            ? [{ label: "Copy notes", onClick: () => copyDraft("Notes copied") }]
            : []),
          ...(workspaceId && !remote
            ? [
                {
                  label: `Switch to ${baseBranch}`,
                  onClick: () => void switchToDefaultBranch(),
                  emphasis: "strong" as const,
                },
              ]
            : []),
        ],
      });
    }

    if (forcePushedAt) {
      const age = relativeAge(new Date(forcePushedAt).toISOString());
      candidates.push({
        kind: "force-pushed",
        tone: "warn",
        message: (
          <>
            Force-pushed {age}
            {lineDrafts.length > 0 &&
              ` · ${unanchoredCount} of your ${plural(lineDrafts.length, "note")} no longer ${
                unanchoredCount === 1 ? "matches" : "match"
              } a line`}
          </>
        ),
        // Both primary actions acknowledge the notice: the user has read
        // it and is now dealing with it, and a notice that keeps shouting
        // through the work it asked for is just occupying the slot the
        // next thing needs. Re-anchoring also clears it on its own once
        // the last note lands, above.
        actions:
          lineDrafts.length > 0
            ? [
                // The diff they were written against — not refetched,
                // because a force-pushed commit may already be gone.
                { label: "Show on old diff", onClick: () => openCodeTab("old-diff") },
                {
                  label: "Re-anchor",
                  onClick: () => {
                    acknowledgeForcePush();
                    openCodeTab("repin");
                  },
                  emphasis: "strong" as const,
                },
              ]
            : [
                {
                  label: "Refresh",
                  onClick: () => {
                    acknowledgeForcePush();
                    onManualRefresh();
                  },
                  emphasis: "strong" as const,
                },
              ],
      });
    }

    // Deliberately no conflict notice. The author's bar already names the
    // conflict in words, and a reviewer can't resolve someone else's
    // conflict from this panel anyway — so a notice here would spend the
    // one slot on a message nobody in this surface can act on.

    if (gitBehind > 0 && !readOnly) {
      if (gitDirtyFiles > 0) {
        candidates.push({
          kind: "remote-ahead-dirty",
          tone: "warn",
          message: (
            <>
              {plural(gitBehind, "commit")} behind, and {plural(gitDirtyFiles, "file")}{" "}
              modified here
            </>
          ),
          // Pull is never offered blind over uncommitted work.
          actions: [
            ...(onOpenChanges
              ? [{ label: "Review changes", onClick: onOpenChanges }]
              : []),
            ...(remote ? [] : [{
              label: "Stash and pull",
              onClick: () => void stashAndPull(),
              busy: inFlight === "stash-pull",
              busyLabel: "Pulling",
              // track() drops this click while a bar state change runs.
              disabled: inFlight != null,
            }]),
            ...(onOpenChanges
              ? [
                  {
                    label: "Commit first",
                    onClick: onOpenChanges,
                    emphasis: "strong" as const,
                  },
                ]
              : []),
          ],
        });
      } else {
        candidates.push({
          kind: "remote-ahead-clean",
          tone: "sky",
          message: (
            <>
              {plural(gitBehind, "commit")} on the remote you don't have · your worktree is
              clean
            </>
          ),
          actions: [
            { label: "What changed", onClick: () => openPrPath("/commits") },
            {
              label: "Pull",
              onClick: () => void pull(),
              emphasis: "strong",
              busy: inFlight === "pull",
              busyLabel: "Pulling",
              disabled: inFlight != null,
            },
          ],
        });
      }
    }

    if (submitError) {
      candidates.push({
        kind: "submit-failed",
        tone: "fail",
        message: (
          <>
            Review didn't send — {submitError}
            {lineDrafts.length > 0
              ? ` · your ${plural(lineDrafts.length, "note")} are still here`
              : pending
                ? " · your notes are still here"
                : ""}
          </>
        ),
        actions: [
          { label: "Copy as markdown", onClick: () => copyDraft("Copied as markdown") },
          {
            label: "Retry",
            onClick: () => {
              // Retry sends exactly what failed — the notes included.
              const last = lastSubmit.current;
              if (lineDrafts.length > 0) {
                void submitWithNotes(
                  last?.verdict ?? getLastVerdict(key),
                  last?.body ?? getReviewDraft(key),
                );
              } else {
                void runSubmit(getLastVerdict(key), getReviewDraft(key));
              }
            },
            emphasis: "primary",
          },
        ],
      });
    }

    if (staleAgeMs != null) {
      candidates.push({
        kind: "stale-data",
        tone: "muted",
        // Stale and labelled beats blank: the content above stays put.
        message: <>Showing data from {shortAge(staleAgeMs)} ago</>,
        actions: [{ label: "Retry now", onClick: onManualRefresh }],
      });
    }

    return mostSevere(candidates);
  }, [
    key,
    workspaceId,
    remote,
    merged,
    closed,
    readOnly,
    isAuthor,
    conflicted,
    forcePushedAt,
    acknowledgeForcePush,
    gitBehind,
    gitDirtyFiles,
    submitError,
    staleAgeMs,
    pr.merged_by,
    pr.merged_at,
    pr.updated_at,
    provider.noun,
    baseBranch,
    copyDraft,
    switchToDefaultBranch,
    onRefresh,
    onManualRefresh,
    onOpenChanges,
    openPrPath,
    pull,
    stashAndPull,
    inFlight,
    runSubmit,
    lineDrafts,
    unanchoredCount,
    openCodeTab,
    submitWithNotes,
  ]);

  // ── Branch controls (page only) ──

  const [checkingOut, setCheckingOut] = useState(false);

  const checkOut = useCallback(() => {
    if (checkingOut) return;
    setCheckingOut(true);
    checkOutPr({
      projectRoot,
      headBranch: pr.head_branch,
      prNumber: pr.number,
      existingWorkspaceId,
    })
      .catch((err) => toast.failure("Couldn't check out the pull request", err))
      .finally(() => setCheckingOut(false));
  }, [checkingOut, projectRoot, pr.head_branch, pr.number, existingWorkspaceId]);

  const copyBranch = useCallback(async () => {
    if (!pr.head_branch) return;
    if (await copyToClipboard(pr.head_branch)) toast.success("Branch name copied");
    else toast.error("Couldn't copy the branch name");
  }, [pr.head_branch]);

  // The strip takes a list, so Timeline arrives without the layout below
  // it moving. A host that does not declare the timeline operation gets
  // no Timeline tab — not an empty one.
  const tabs: ReviewTab[] = [
    { id: "summary", label: "Summary" },
    ...(operations.timeline ? [{ id: "timeline", label: "Timeline" }] : []),
    { id: "code", label: "Code", count: pr.changed_files ?? null },
  ];

  // A host that declares nothing cannot even be read here, so there is
  // no detail to render — only the sentence and the browser (4b). The
  // backend refuses these operations anyway; drawing the surface first
  // and letting each control fail would be the same answer delivered
  // five times, badly.
  if (!operations.list_read) {
    return <UnsupportedHostState provider={provider} url={pr.url} />;
  }

  // A phone can lose most of its height to the keyboard. Let the title
  // and branch scroll away while the tabs and review action stay in reach.
  const heading = (
    <>
      <ReviewHeader
        pr={pr}
        provider={provider}
        repoSlug={repoSlug}
        checkedOutHere={checkedOutHere}
        checkout={
          showCheckout
            ? {
                hasWorkspace: !!existingWorkspaceId,
                busy: checkingOut,
                onCheckOut: checkOut,
                onCopyBranch: copyBranch,
              }
            : undefined
        }
        onRefresh={onManualRefresh}
      />

      <ReviewTabStrip
        tabs={tabs}
        activeId={activeTab}
        onSelect={(tab) => {
          if (mobile && tab !== activeTab) {
            // The sticky tabs share a single scroller. A deep offset in
            // Summary should not skip the first file or timeline entries.
            const viewport = scrollArea.current?.querySelector('[data-slot="scroll-area-viewport"]');
            if (viewport) viewport.scrollTop = 0;
          }
          setActiveTab(tab);
        }}
        trailing={
          activeTab === "timeline" ? (
            <TimelineFilterPicker value={timelineFilter} onChange={setTimelineFilter} />
          ) : undefined
        }
      />
    </>
  );

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="review-detail">
      {!mobile && <div className="shrink-0">{heading}</div>}
      <ScrollArea
        ref={scrollArea}
        className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block"
        data-testid="review-scroll"
      >
        {mobile && heading}
        {activeTab === "timeline" ? (
          <ReviewTimeline
            entries={timelineEntries}
            loading={timelineQuery.isFetching && !timelineQuery.data}
            staleAgeMs={timelineStaleAgeMs}
          />
        ) : activeTab === "code" ? (
          <ReviewCodeTab
            // Keyed by draft, like the two sheets, and for the same reason:
            // everything the tab holds locally — the live selection, the
            // composer's text, which note is being edited or re-pinned — is
            // about *this* pull request. `ReviewDetail` is not itself keyed
            // by PR, so switching from one to another while a composer was
            // open would otherwise hand the new PR the old one's paragraph
            // the moment a row at the same coordinates existed.
            key={key}
            draftKey={key}
            cwd={cwd}
            prNumber={pr.number}
            headOid={pr.head_ref_oid}
            diffText={diffText}
            // `isFetching`, not `isPending`: a query that isn't running
            // reports "pending" forever, and a spinner that never resolves
            // is a worse lie than an empty state.
            loading={diffQuery.isFetching}
            error={diffQuery.error ? String(diffQuery.error) : null}
            // Rendered from the declaration, not from the host's name.
            canDraftLineNotes={operations.line_comments && !readOnly}
            canCommentNow={operations.line_comments && !readOnly}
            onPosted={onRefresh}
            intent={codeIntent}
            onIntentHandled={clearCodeIntent}
            threads={threads}
            onSendToAgent={canHandOff ? sendThreadToAgent : undefined}
            onReply={operations.thread_reply && !readOnly ? replyToThread : undefined}
            onSetResolved={
              operations.thread_resolve && !readOnly ? setThreadResolved : undefined
            }
            suggestionTargetFor={suggestionTargetFor}
          />
        ) : (
          /* Status before description, deliberately: what you need to know
             about this PR right now is whether it's healthy, not what its
             author wrote about it a day ago. */
          /* Full width, like the rest of the app's surfaces: the detail is
             a working pane, not a document page. Only the border gutters
             hold it off the edges. */
          <div className="flex flex-1 flex-col gap-6 pt-2 pr-2.5 pb-5 pl-4.5">
            <ReviewChecks
              checks={checks}
              isLoading={checksLoading}
              cwd={cwd}
              prNumber={pr.number}
              onFixWithAgent={canHandOff ? fixCheckWithAgent : undefined}
              handoffCaption={handoffCaption}
            />

            {!readOnly && (
              <ReviewReviewers
                pr={pr}
                cwd={cwd}
                // No 4d row of its own: requesting a review is a write to the
                // conversation, which is exactly what `comment` declares.
                canRequestReview={operations.comment}
                onRequested={onRefresh}
              />
            )}

            <ReviewDescription
              body={pr.body}
              cwd={cwd}
              prNumber={pr.number}
              draftKey={key}
              canEdit={operations.comment && isAuthor}
              readOnly={readOnly}
              onSaved={onRefresh}
            />

            <ReviewThreads
              draftKey={key}
              reviews={reviews}
              inlineComments={inlineComments}
              threads={threads}
              isLoading={commentsLoading || (threadsQuery.isFetching && !threadsQuery.data)}
              onSendToAgent={canHandOff ? sendThreadToAgent : undefined}
              // Undeclared ⇒ absent ⇒ never drawn. There is no disabled
              // reply box and no Resolve button that answers with an
              // apology; the thread list is simply something you read.
              onReply={operations.thread_reply && !readOnly ? replyToThread : undefined}
              onSetResolved={
                operations.thread_resolve && !readOnly ? setThreadResolved : undefined
              }
              suggestionTargetFor={suggestionTargetFor}
              onJumpToLine={jumpToLine}
            />
          </div>
        )}
      </ScrollArea>

      <div data-review-footer className="shrink-0">
        {/* Pending notes are named on every tab, not just the one they
            were written on — a review nobody can see is easy to forget. */}
        {lineDrafts.length > 0 && !readOnly && (
          <ReviewDraftFooter
            drafts={lineDrafts}
            onDiscard={() => clearLineDrafts(key)}
            onSubmit={() => setSubmitSheetOpen(true)}
          />
        )}

        {/* One notice slot, directly above the bar. */}
        {notice && <ReviewDriftNotice notice={notice} />}

        {mobile && barState === "reviewer" ? (
          lineDrafts.length === 0 && (operations.comment || operations.approve || operations.request_changes) && (
            <button
              type="button"
              className="mobile-review-trigger"
              disabled={submitting}
              onClick={() => setSubmitSheetOpen(true)}
            >
              {getReviewDraft(key) ? "Continue review" : "Review pull request"}
            </button>
          )
        ) : (
          <ReviewActionBar
            state={barState}
            draftKey={key}
            sentence={barSentence}
            blockedByConflicts={conflicted}
            blockedKind={
              conflicted
                ? "needs-you"
                : failedCount > 0
                  ? "failed"
                  : runningCount > 0
                    ? "working"
                    : "idle"
            }
            merging={merging}
            submitting={submitting}
            mergeStrategy={strategy}
            canRequestChanges={operations.request_changes}
            canApprove={operations.approve}
            canComment={operations.comment}
            canMerge={operations.merge_with_strategies}
            canChangeState={canChangeState}
            pending={inFlight}
            // A verdict from the bar sends the pending line notes with it.
            //
            // The bar and the submit sheet are two doors onto the same act,
            // and the bar used to go through the plain review call — so
            // approving from it published the verdict and left every line
            // note sitting in the draft store, invisible to the author and
            // still marked pending here. With no drafts this is the same
            // request it always was.
            onSubmitReview={(event, body) =>
              void (lineDrafts.length > 0
                ? submitWithNotes(event, body)
                : runSubmit(event, body))
            }
            onOpenMergeSheet={() => {
              setMergeError(null);
              setMergeSheetOpen(true);
            }}
            onPickStrategy={(next) => {
              setStrategy(next);
              setMergeStrategy(next);
            }}
            onReadyForReview={() => void markReady()}
            onClose={() => void closePr()}
            // Closed, not merged: the one record a state change can undo.
            // Offered to the author, like Close itself.
            onReopen={
              closed && isAuthor && canChangeState
                ? () => void reopenPr()
                : undefined
            }
            onRebase={() => openPrPath("/conflicts")}
            onResolveConflicts={canHandOff ? resolveConflictsWithAgent : undefined}
          />
        )}
      </div>

      {submitSheetOpen && (
        <ReviewSubmitSheet
          // Same reason as the merge sheet: body and verdict are seeded
          // once per mount, so the mount has to end when the PR changes.
          key={key}
          open
          prNumber={pr.number}
          draftKey={key}
          drafts={lineDrafts}
          // One draft pool: whatever is half-written in the action bar
          // is the same text this review's body starts from.
          initialBody={getReviewDraft(key)}
          initialVerdict={getLastVerdict(key)}
          canComment={operations.comment}
          canRequestChanges={operations.request_changes}
          canApprove={operations.approve}
          submitting={submitting}
          blockedReason={blockedSubmitReason}
          onReanchor={() => {
            setSubmitSheetOpen(false);
            openCodeTab("repin");
          }}
          onCancel={() => setSubmitSheetOpen(false)}
          onSubmit={(verdict, body) => {
            if (lineDrafts.length > 0) void submitWithNotes(verdict, body);
            else void runSubmit(verdict, body).finally(() => setSubmitSheetOpen(false));
          }}
        />
      )}

      {mergeSheetOpen && (
        <MergeSheet
          // The commit title is seeded from props into `useState`, which
          // is only ever right because a fresh sheet is a fresh mount.
          // The panel's `ReviewDetail` is not keyed by pull request, so
          // the PR under an open sheet can change; keying it here makes
          // the assumption true rather than lucky.
          key={pr.number}
          open
          prNumber={pr.number}
          prTitle={pr.title}
          headBranch={pr.head_branch}
          merging={merging}
          blockedReason={blockedReason}
          error={mergeError}
          onCancel={() => setMergeSheetOpen(false)}
          onConfirm={(payload) => void confirmMerge(payload)}
        />
      )}
    </div>
  );
}
