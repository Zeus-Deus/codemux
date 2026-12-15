import { Kbd } from "@/components/ui/kbd";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  ShieldCheck,
  ShieldAlert,
  MessageSquare,
  Copy,
  Clock,
  ChevronRight,
} from "lucide-react";
import type {
  InlineReviewComment,
  PrReviewThread,
  PrThreadComment,
  ReviewComment,
} from "@/tauri/types";
import type { ReviewThreadTask } from "@/lib/pr-agent-handoff";
import type { AnchorSide } from "@/lib/pr-anchor";
import { hasSuggestion } from "@/lib/pr-suggestion";
import { modEnterLabel } from "@/lib/keybind-utils";
import { toast } from "@/lib/toast";
import { copyToClipboard, COPY_FAILED_MESSAGE } from "@/lib/clipboard";
import { useThreadReplyDraft, type DraftKey } from "./pr-drafts";
import { cn } from "@/lib/utils";
import { CollapsibleSection } from "./collapsible-section";
import { CommentBody, type SuggestionTarget } from "./review-comment-body";
import {
  btnCard,
  btnCardXs,
  btnEmberXs,
  plural,
  tzBody,
  tzEyebrow,
  tzMeta,
  tzMetaNum,
  tzRowTitle,
  underRowInset,
  spinnerRing,
} from "./review-ui";
import { StatusSymbol } from "@/components/ui/status-indicator";

function ReviewStateIcon({ state }: { state: string }) {
  if (state === "APPROVED")
    return <ShieldCheck className="size-3 text-ok shrink-0" />;
  if (state === "CHANGES_REQUESTED")
    return <ShieldAlert className="size-3 text-bad shrink-0" />;
  if (state === "PENDING")
    return <Clock className="size-3 text-muted-foreground shrink-0" />;
  return <MessageSquare className="size-3 text-muted-foreground shrink-0" />;
}

function AuthorAvatar({ name }: { name: string }) {
  const initial = name ? name[0].toUpperCase() : "?";
  return (
    <div className="size-5 rounded-full bg-muted flex items-center justify-center shrink-0">
      <span className={cn("font-medium text-muted-foreground", tzMeta)}>
        {initial}
      </span>
    </div>
  );
}

function formatDate(dateStr: string): string {
  if (!dateStr) return "";
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffHours = Math.floor(diffMs / 3600000);
  if (diffHours < 1) return "just now";
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return date.toLocaleDateString();
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (!(await copyToClipboard(text))) {
      toast.error(COPY_FAILED_MESSAGE);
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <Button
      size="icon-xs"
      variant="ghost"
      className="opacity-0 group-hover/comment:opacity-100 transition-opacity duration-150"
      onClick={handleCopy}
      title="Copy comment"
      aria-label={copied ? "Copied" : "Copy comment"}
    >
      {copied ? (
        <span className={cn("text-ok", tzEyebrow)}>ok</span>
      ) : (
        <Copy className="size-3" />
      )}
    </Button>
  );
}

export type SuggestionResolver = (anchor: {
  path: string;
  side: AnchorSide;
  start: number;
  end: number;
}) => SuggestionTarget | null;

export type JumpToLine = (path: string, side: AnchorSide, line: number) => void;

export function threadSide(thread: PrReviewThread): AnchorSide {
  return thread.side === "LEFT" ? "LEFT" : "RIGHT";
}

const ANCHOR_PILL = "font-mono px-0 text-subtle-foreground truncate";

function AnchorPill({
  path,
  line,
  side = "RIGHT",
  onJump,
}: {
  path: string | null;
  line: number | null;
  side?: AnchorSide;
  onJump?: JumpToLine;
}) {
  if (!path) return null;
  const label = (
    <>
      {path}
      {line != null && `:${line}`}
    </>
  );
  if (!onJump || line == null) {
    return <span className={cn(ANCHOR_PILL, tzMeta)}>{label}</span>;
  }
  return (
    <button
      type="button"
      data-testid="thread-anchor"
      title="Show in Code"
      onClick={() => onJump(path, side, line)}
      className={cn(
        ANCHOR_PILL,
        "min-w-0 rounded-sm outline-none transition-colors duration-100 hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/60",
        tzMeta,
      )}
    >
      {label}
    </button>
  );
}

function SendToAgentButton({ onSend }: { onSend: () => Promise<unknown> }) {
  const [sending, setSending] = useState(false);
  return (
    <button
      type="button"
      className={btnEmberXs}
      data-testid="send-thread-to-agent"
      disabled={sending}
      onClick={() => {
        if (sending) return;
        setSending(true);
        onSend()
          .catch((err) => toast.failure("Couldn't send the thread to an agent", err))
          .finally(() => setSending(false));
      }}
    >
      {sending ? (
        <>
          <span
            aria-hidden
            className={spinnerRing}
          />
          Sending
        </>
      ) : (
        "Send to agent"
      )}
    </button>
  );
}

function ThreadReplyBox({
  draftKey,
  threadId,
  onReply,
}: {
  draftKey: DraftKey;
  threadId: string;
  onReply: (body: string) => Promise<unknown>;
}) {
  const [{ body, sending, error }, update] = useThreadReplyDraft(draftKey, threadId);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [body]);

  const send = () => {
    const text = body.trim();
    if (!text || sending) return;
    update((current) => ({ ...current, sending: true, error: null }));
    onReply(text)
      .then(() => update((current) => ({
        // A slow reply must not erase a newer edit, even after remount.
        body: current.body === body ? "" : current.body,
        sending: false,
        error: null,
      })))
      .catch((err) => update((current) => ({ ...current, sending: false, error: String(err) })));
  };

  return (
    <div className="space-y-1.5" data-testid="thread-reply">
      <textarea
        ref={ref}
        rows={1}
        value={body}
        placeholder="Reply…"
        onChange={(e) => update((current) => ({ ...current, body: e.target.value }))}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            ref.current?.blur();
            return;
          }
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            send();
          }
        }}
        data-testid={`thread-reply-input-${threadId}`}
        aria-label="Reply to this thread"
        className={cn(
          "w-full resize-none overflow-y-auto rounded-md border border-line-strong bg-popover px-2 py-1.5 leading-relaxed text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/60",
          tzBody,
        )}
      />
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          className={cn(btnCardXs, "px-2.5")}
          data-testid={`thread-reply-send-${threadId}`}
          disabled={sending || !body.trim()}
          onClick={send}
        >
          {sending ? "Sending" : "Reply"}
        </button>
        <span className="flex-1" />
        <Kbd>{modEnterLabel()}</Kbd>
      </div>
      {error && (
        <div
          role="status"
          data-testid={`thread-reply-error-${threadId}`}
          className="flex flex-wrap items-center gap-2 rounded-md bg-popover px-2.5 py-1.5"
        >
          <StatusSymbol status="failed" size="sm" labelled={false} />
          <span className={cn("min-w-[8rem] flex-1 leading-snug text-muted-foreground", tzMeta)}>
            Reply didn't send — {error} · your words are still here
          </span>
          <button
            type="button"
            className={btnEmberXs}
            data-testid={`thread-reply-retry-${threadId}`}
            onClick={send}
          >
            Retry
          </button>
        </div>
      )}
    </div>
  );
}

function ResolveButton({
  thread,
  resolved,
  onToggle,
}: {
  thread: PrReviewThread;
  resolved: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={cn(btnCard, "h-6 rounded-sm px-2", tzMeta)}
      data-testid={`thread-resolve-${thread.id}`}
      onClick={onToggle}
    >
      {resolved ? "Unresolve" : "Resolve"}
    </button>
  );
}

function ThreadComment({
  comment,
  target,
}: {
  comment: PrThreadComment;
  target?: SuggestionTarget | null;
}) {
  return (
    <div className="group/comment space-y-0.5">
      <div className="flex items-center gap-1.5">
        <AuthorAvatar name={comment.author} />
        <span className={cn("font-medium text-foreground truncate", tzRowTitle)}>
          {comment.author}
        </span>
        {comment.created_at && (
          <span className={cn("text-muted-foreground", tzMeta)}>
            {formatDate(comment.created_at)}
          </span>
        )}
        <span className="flex-1" />
        <CopyButton text={comment.body} />
      </div>
      <CommentBody body={comment.body} target={target} className="pl-7" />
    </div>
  );
}

export interface ThreadProps {
  draftKey: DraftKey;
  thread: PrReviewThread;
  resolved: boolean;
  onSendToAgent?: (task: ReviewThreadTask) => Promise<unknown>;
  onReply?: (thread: PrReviewThread, body: string) => Promise<unknown>;
  onSetResolved?: (thread: PrReviewThread, resolved: boolean) => void;
  suggestionTargetFor?: SuggestionResolver;
  onJumpToLine?: JumpToLine;
}

function useSuggestionTarget(
  thread: PrReviewThread,
  suggestionTargetFor?: SuggestionResolver,
): SuggestionTarget | null {
  return useMemo(() => {
    if (!suggestionTargetFor || !thread.path || thread.line == null) return null;
    if (!thread.comments.some((c) => hasSuggestion(c.body))) return null;
    const side = threadSide(thread);
    if (thread.start_side && thread.start_side !== side) return null;
    return suggestionTargetFor({
      path: thread.path,
      side,
      start: thread.start_line ?? thread.line,
      end: thread.line,
    });
  }, [thread, suggestionTargetFor]);
}

function ThreadActions({
  thread,
  resolved,
  onSendToAgent,
  onSetResolved,
  leading,
}: ThreadProps & { leading?: ReactNode }) {
  const root = thread.comments[0];
  const last = thread.comments[thread.comments.length - 1] ?? root;
  const canSend = !!onSendToAgent && !resolved;
  const canResolve = !!onSetResolved && thread.is_resolvable;
  if (!leading && !canSend && !canResolve) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 pl-7">
      {leading}
      {canSend && (
        <SendToAgentButton
          onSend={() =>
            onSendToAgent({
              kind: "review-thread",
              reviewer: last.author,
              body: last.body,
              path: thread.path,
              line: thread.line,
              verdict: null,
              parent:
                last.id !== root.id ? { author: root.author, body: root.body } : null,
            })
          }
        />
      )}
      {canResolve && (
        <ResolveButton
          thread={thread}
          resolved={resolved}
          onToggle={() => onSetResolved(thread, !resolved)}
        />
      )}
    </div>
  );
}

function ThreadBody(props: ThreadProps) {
  const { thread, onReply, suggestionTargetFor } = props;
  const target = useSuggestionTarget(thread, suggestionTargetFor);

  return (
    <div className="space-y-2">
      {thread.comments.map((comment) => (
        <ThreadComment key={comment.id} comment={comment} target={target} />
      ))}

      <ThreadActions {...props} />

      {onReply && (
        <div className="pl-7">
          <ThreadReplyBox
            draftKey={props.draftKey}
            threadId={thread.id}
            onReply={(body) => onReply(thread, body)}
          />
        </div>
      )}
    </div>
  );
}

function OutdatedLabel() {
  return (
    <span data-testid="thread-outdated" className={cn("text-muted-foreground", tzMeta)}>
      Outdated
    </span>
  );
}

function UnresolvedThread(props: ThreadProps) {
  const { thread, onJumpToLine } = props;
  return (
    <div
      data-testid="review-thread"
      data-thread-id={thread.id}
      data-resolved="false"
      className="space-y-1.5 rounded-md px-1 py-1"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <AnchorPill
          path={thread.path}
          line={thread.line}
          side={threadSide(thread)}
          onJump={onJumpToLine}
        />
        {thread.is_outdated && <OutdatedLabel />}
      </div>
      <ThreadBody {...props} />
    </div>
  );
}

function ResolvedThread(props: ThreadProps) {
  const { thread, onJumpToLine } = props;
  const [open, setOpen] = useState(false);

  return (
    <div
      data-testid="review-thread"
      data-thread-id={thread.id}
      data-resolved="true"
      className="rounded-md px-1 py-0.5"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <button
          type="button"
          data-testid={`thread-resolved-header-${thread.id}`}
          aria-expanded={open}
          className="flex shrink-0 items-center gap-1.5 rounded-sm px-0.5 py-1 text-left transition-colors duration-150 hover:bg-sel"
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronRight
            className={cn(
              "size-3 shrink-0 text-muted-foreground transition-transform duration-150",
              open && "rotate-90",
            )}
          />
          <span className={cn("text-muted-foreground", tzMeta)}>
            Resolved · {thread.comments.length}{" "}
            {thread.comments.length === 1 ? "comment" : "comments"}
          </span>
        </button>
        <AnchorPill
          path={thread.path}
          line={thread.line}
          side={threadSide(thread)}
          onJump={onJumpToLine}
        />
        {thread.is_outdated && <OutdatedLabel />}
      </div>
      {open && (
        <div className="pt-1">
          <ThreadBody {...props} />
        </div>
      )}
    </div>
  );
}

export function CodeThread(props: ThreadProps) {
  const { thread, resolved } = props;
  const [open, setOpen] = useState(false);
  const target = useSuggestionTarget(thread, props.suggestionTargetFor);
  const root = thread.comments[0];
  const replies = thread.comments.length - 1;

  if (resolved && !open) {
    return (
      <div className={cn("my-0.5 font-sans whitespace-normal", underRowInset)}>
        <button
          type="button"
          data-testid="code-thread"
          data-thread-id={thread.id}
          data-resolved="true"
          aria-expanded={false}
          onClick={() => setOpen(true)}
          className={cn(
            "inline-flex h-5 max-w-full items-center gap-1 rounded-sm bg-surface-1 px-1.5 text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground",
            tzMeta,
          )}
        >
          <ChevronRight className="size-3 shrink-0" />
          <span className="truncate">
            Resolved · {root.author} · {plural(thread.comments.length, "comment")}
          </span>
        </button>
      </div>
    );
  }

  const canOpen = open || replies > 0 || !!props.onReply;
  const toggle = canOpen && (
    <button
      type="button"
      data-testid={`code-thread-toggle-${thread.id}`}
      aria-expanded={open}
      className={cn(btnCardXs, "text-muted-foreground hover:text-foreground")}
      onClick={() => setOpen((v) => !v)}
    >
      {open
        ? resolved
          ? "Fold"
          : "Hide replies"
        : replies > 0
          ? plural(replies, "reply", "replies")
          : "Reply"}
    </button>
  );

  return (
    <div
      data-testid="code-thread"
      data-thread-id={thread.id}
      data-resolved={resolved ? "true" : "false"}
      className={cn(
        "my-1 space-y-2 rounded-md bg-surface-1 px-3 py-2 font-sans whitespace-normal",
        underRowInset,
      )}
    >
      {thread.is_outdated && <OutdatedLabel />}
      {open ? (
        <>
          <ThreadBody {...props} />
          <div className="pl-7">{toggle}</div>
        </>
      ) : (
        <>
          <ThreadComment comment={root} target={target} />
          <ThreadActions {...props} leading={toggle} />
        </>
      )}
    </div>
  );
}

export function useOptimisticResolve(
  threads: PrReviewThread[],
  onSetResolved?: (thread: PrReviewThread, resolved: boolean) => Promise<unknown>,
) {
  const [pendingResolve, setPendingResolve] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setPendingResolve((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [id, value] of Object.entries(prev)) {
        const thread = threads.find((t) => t.id === id);
        if (!thread || thread.is_resolved === value) {
          changed = true;
          continue;
        }
        next[id] = value;
      }
      return changed ? next : prev;
    });
  }, [threads]);

  const resolvedOf = useCallback(
    (thread: PrReviewThread) => pendingResolve[thread.id] ?? thread.is_resolved,
    [pendingResolve],
  );

  const toggleResolved = useMemo(() => {
    if (!onSetResolved) return undefined;
    return (thread: PrReviewThread, resolved: boolean) => {
      setPendingResolve((prev) => ({ ...prev, [thread.id]: resolved }));
      onSetResolved(thread, resolved).catch((err) => {
        setPendingResolve((prev) => {
          const next = { ...prev };
          delete next[thread.id];
          return next;
        });
        toast.failure(resolved ? "Couldn't resolve the thread" : "Couldn't reopen the thread", err);
      });
    };
  }, [onSetResolved]);

  return { resolvedOf, toggleResolved };
}

interface Props {
  draftKey: DraftKey;
  reviews: ReviewComment[];
  inlineComments: InlineReviewComment[];
  threads?: PrReviewThread[];
  isLoading?: boolean;
  onSendToAgent?: (task: ReviewThreadTask) => Promise<unknown>;
  onReply?: (thread: PrReviewThread, body: string) => Promise<unknown>;
  onSetResolved?: (thread: PrReviewThread, resolved: boolean) => Promise<unknown>;
  suggestionTargetFor?: SuggestionResolver;
  onJumpToLine?: JumpToLine;
}

interface GroupedReview {
  review: ReviewComment;
  inlineComments: InlineReviewComment[];
}

export function ReviewThreads({
  draftKey,
  reviews,
  inlineComments,
  threads = [],
  isLoading = false,
  onSendToAgent,
  onReply,
  onSetResolved,
  suggestionTargetFor,
  onJumpToLine,
}: Props) {
  const { resolvedOf, toggleResolved } = useOptimisticResolve(threads, onSetResolved);

  /**
   * What the flat lists must no longer draw.
   *
   * A comment that lives in a thread is rendered by the thread, which
   * knows things the flat list does not (is it resolved, is it
   * outdated, what was replied). The join is the REST id the GraphQL
   * payload carries alongside its node id.
   *
   * Review *summaries* are a different resource and survive: "Left two
   * notes on the draft store" is the verdict, not a thread comment. The
   * body match is what keeps that true on GitLab, where a review summary
   * and a thread comment are the same note and share an id space.
   */
  const bodyByCommentId = useMemo(() => {
    const map = new Map<number, string>();
    for (const thread of threads) {
      for (const comment of thread.comments) {
        if (comment.database_id != null) map.set(comment.database_id, comment.body);
      }
    }
    return map;
  }, [threads]);

  const visibleInline = useMemo(
    () => inlineComments.filter((c) => !bodyByCommentId.has(c.id)),
    [inlineComments, bodyByCommentId],
  );

  const visibleReviews = useMemo(
    () => reviews.filter((r) => bodyByCommentId.get(r.id) !== r.body),
    [reviews, bodyByCommentId],
  );

  const grouped = useMemo(() => {
    const inlineByReview = new Map<number, InlineReviewComment[]>();
    const orphanInline: InlineReviewComment[] = [];

    for (const c of visibleInline) {
      if (c.in_reply_to_id) continue;
      if (c.pull_request_review_id) {
        const existing = inlineByReview.get(c.pull_request_review_id) ?? [];
        existing.push(c);
        inlineByReview.set(c.pull_request_review_id, existing);
      } else {
        orphanInline.push(c);
      }
    }

    const result: GroupedReview[] = visibleReviews.map((r) => ({
      review: r,
      inlineComments: inlineByReview.get(r.id) ?? [],
    }));

    const shown = new Set(visibleReviews.map((r) => r.id));
    for (const [reviewId, list] of inlineByReview) {
      if (!shown.has(reviewId)) orphanInline.push(...list);
    }

    if (orphanInline.length > 0) {
      result.push({
        review: {
          id: 0,
          author: orphanInline[0].author,
          body: "",
          state: "COMMENTED",
          created_at: orphanInline[0].created_at,
        },
        inlineComments: orphanInline,
      });
    }

    return result;
  }, [visibleReviews, visibleInline]);

  const unresolvedThreads = threads.filter((t) => !resolvedOf(t));
  const resolvedThreads = threads.filter((t) => resolvedOf(t));

  const legacyCount =
    visibleReviews.length + visibleInline.filter((c) => !c.in_reply_to_id).length;
  const totalCount = threads.length + legacyCount;

  const threadProps = (thread: PrReviewThread): ThreadProps => ({
    draftKey,
    thread,
    resolved: resolvedOf(thread),
    onSendToAgent,
    onReply,
    onSetResolved: toggleResolved,
    suggestionTargetFor,
    onJumpToLine,
  });

  return (
    <CollapsibleSection
      label="Comments"
      count={totalCount}
      rightSlot={
        threads.length > 0 ? (
          <span
            data-testid="unresolved-count"
            className={cn("tabular-nums text-subtle-foreground", tzMetaNum)}
          >
            {unresolvedThreads.length} unresolved
          </span>
        ) : undefined
      }
    >
      <div className="space-y-3">
        {totalCount === 0 ? (
          isLoading ? (
            <>
              <Skeleton className="h-4 w-3/4 mx-1 my-0.5" />
              <Skeleton className="h-4 w-2/3 mx-1 my-0.5" />
              <Skeleton className="h-4 w-1/2 mx-1 my-0.5" />
            </>
          ) : (
            <p className={cn("text-muted-foreground px-1 py-1", tzBody)}>
              No comments yet.
            </p>
          )
        ) : null}

        {unresolvedThreads.map((thread) => (
          <UnresolvedThread key={thread.id} {...threadProps(thread)} />
        ))}

        {grouped.map((g) => (
          <div
            key={
              g.review.id !== 0
                ? `review-${g.review.id}`
                : `orphan-${g.inlineComments[0]?.id ?? "empty"}`
            }
            className="space-y-1"
          >
            <div className="flex items-center gap-1.5 px-1 py-0.5">
              <AuthorAvatar name={g.review.author} />
              <span className={cn("font-medium text-foreground truncate", tzRowTitle)}>
                {g.review.author}
              </span>
              <ReviewStateIcon state={g.review.state} />
              {g.review.created_at && (
                <span className={cn("text-muted-foreground", tzMeta)}>
                  {formatDate(g.review.created_at)}
                </span>
              )}
            </div>

            {g.review.body && (
              <div className="space-y-1 pl-7 pr-1">
                <div className="group/comment flex items-start gap-1.5">
                  <CommentBody body={g.review.body} className="flex-1" />
                  <CopyButton text={g.review.body} />
                </div>
                {onSendToAgent && g.inlineComments.length === 0 && (
                  <SendToAgentButton
                    onSend={() =>
                      onSendToAgent({
                        kind: "review-thread",
                        reviewer: g.review.author,
                        body: g.review.body,
                        verdict: g.review.state,
                      })
                    }
                  />
                )}
              </div>
            )}

            {g.inlineComments.map((ic) => (
              <div
                key={`${g.review.id}-${ic.id}`}
                className="group/comment ml-7 mr-1 border-l-2 border-line pl-2 space-y-1"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <AnchorPill
                    path={ic.path}
                    line={ic.line}
                    side={ic.side === "LEFT" ? "LEFT" : "RIGHT"}
                    onJump={onJumpToLine}
                  />
                  <CopyButton text={ic.body} />
                </div>
                <CommentBody body={ic.body} />
                {onSendToAgent && (
                  <SendToAgentButton
                    onSend={() =>
                      onSendToAgent({
                        kind: "review-thread",
                        reviewer: ic.author,
                        body: ic.body,
                        path: ic.path,
                        line: ic.line,
                        verdict: g.review.state,
                        parent:
                          g.review.body && g.review.id !== 0
                            ? { author: g.review.author, body: g.review.body }
                            : null,
                      })
                    }
                  />
                )}
              </div>
            ))}
          </div>
        ))}

        {resolvedThreads.map((thread) => (
          <ResolvedThread key={thread.id} {...threadProps(thread)} />
        ))}
      </div>
    </CollapsibleSection>
  );
}
