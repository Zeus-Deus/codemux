import { Kbd } from "@/components/ui/kbd";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { Check, ChevronDown } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { toast } from "@/lib/toast";
import { modEnterLabel } from "@/lib/keybind-utils";
import {
  btnCard,
  btnCardStrong,
  btnEmber,
  btnGreenMuted,
  btnGreenSolid,
  btnGreenTint,
  btnQuiet,
  reviewBodyRequirement,
  spinnerRing,
  tzBody,
  tzMetaNum,
} from "./review-ui";
import { MERGE_STRATEGIES } from "./merge-sheet";
import {
  getLastVerdict,
  getReviewDraft,
  setLastVerdict,
  setReviewDraft,
  type DraftKey,
} from "./pr-drafts";

export type ActionBarState =
  | "record"
  | "reviewer"
  | "author-draft"
  | "author-green"
  | "author-blocked";

export type PendingStateChange = "ready" | "close" | "reopen";

export type PendingWork = PendingStateChange | "pull" | "stash-pull";

export interface ActionBarProps {
  state: ActionBarState;
  draftKey: DraftKey;
  sentence: string;
  blockedByConflicts?: boolean;
  blockedKind?: "failed" | "working" | "needs-you" | "idle";
  merging: boolean;
  submitting: boolean;
  mergeStrategy: string;
  canRequestChanges: boolean;
  canApprove: boolean;
  canComment: boolean;
  canMerge: boolean;
  canChangeState: boolean;
  pending?: PendingWork | null;
  onSubmitReview: (event: string, body: string) => void;
  onOpenMergeSheet: () => void;
  onPickStrategy: (strategy: string) => void;
  onReadyForReview: () => void;
  onClose: () => void;
  onReopen?: () => void;
  onRebase?: () => void;
  onResolveConflicts?: () => Promise<unknown>;
}

export function ReviewActionBar(props: ActionBarProps) {
  const { state, sentence, merging } = props;
  const pending = props.pending ?? null;
  const sentenceId = useId();

  return (
    <div
      className="mx-2.5 mb-2.5 flex flex-col gap-2 rounded-lg bg-popover py-2 pr-2 pl-3.5 shadow-float"
      data-testid="review-action-bar"
      data-bar-state={state}
    >
      {state === "reviewer" ? (
        <ReviewerBar {...props} />
      ) : state === "record" ? (
        <div className="flex items-center gap-2">
          <span className={cn("flex-1 text-muted-foreground", tzBody)}>{sentence}</span>
          {props.onReopen && (
            <button
              type="button"
              className={btnCard}
              data-testid="review-reopen"
              disabled={pending != null}
              onClick={props.onReopen}
            >
              {pending === "reopen" ? (
                <>
                  <span aria-hidden className={spinnerRing} />
                  Reopening
                </>
              ) : (
                "Reopen"
              )}
            </button>
          )}
        </div>
      ) : state === "author-draft" ? (
        <div className="flex items-center gap-2">
          <span
            className={cn(
              "flex flex-1 items-center gap-1.5 text-muted-foreground",
              tzMetaNum,
            )}
          >
            <StatusSymbol status="idle" labelled={false} />
            Draft · reviewers aren't notified
          </span>
          {props.canChangeState && (
            <>
              <ConfirmCloseButton
                onClose={props.onClose}
                closing={pending === "close"}
                disabled={pending != null}
              />
              <button
                type="button"
                className={btnCardStrong}
                data-testid="review-primary-action"
                disabled={pending != null}
                onClick={props.onReadyForReview}
              >
                {pending === "ready" ? (
                  <>
                    <span aria-hidden className={spinnerRing} />
                    Marking ready
                  </>
                ) : (
                  "Ready for review"
                )}
              </button>
            </>
          )}
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <span
            className={cn(
              "flex min-w-0 flex-1 items-center gap-1.5 text-muted-foreground",
              tzMetaNum,
            )}
          >
            <StatusSymbol
              status={state === "author-green" ? "done" : (props.blockedKind ?? "idle")}
              labelled={false}
            />
            <span
              id={sentenceId}
              className={cn("truncate", state !== "author-green" && "font-medium text-foreground")}
              data-testid="bar-sentence"
            >
              {sentence}
            </span>
          </span>
          {props.blockedByConflicts && props.onResolveConflicts && (
            <ResolveWithAgentButton onResolve={props.onResolveConflicts} />
          )}
          {props.blockedByConflicts && props.onRebase && (
            <button type="button" className={btnCard} onClick={props.onRebase}>
              Rebase
            </button>
          )}
          {!props.blockedByConflicts && props.canMerge && (
            <StrategyPicker
              value={props.mergeStrategy}
              onPick={props.onPickStrategy}
              disabled={merging}
            />
          )}
          {props.canMerge && (
          <button
            type="button"
            data-testid="review-primary-action"
            className={state === "author-green" ? btnGreenSolid : btnGreenMuted}
            onClick={props.onOpenMergeSheet}
            aria-describedby={sentenceId}
          >
            {merging ? (
              <>
                <span aria-hidden className={spinnerRing} />
                Merging
              </>
            ) : (
              "Merge"
            )}
          </button>
          )}
        </div>
      )}
    </div>
  );
}

export const CLOSE_CONFIRM_MS = 3000;

function ConfirmCloseButton({
  onClose,
  closing,
  disabled,
}: {
  onClose: () => void;
  closing: boolean;
  disabled: boolean;
}) {
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), CLOSE_CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [armed]);

  return (
    <button
      type="button"
      className={cn(btnCard, armed && !closing && "text-bad")}
      data-testid="review-close"
      data-armed={armed}
      disabled={disabled}
      onClick={() => {
        if (!armed) {
          setArmed(true);
          return;
        }
        setArmed(false);
        onClose();
      }}
    >
      {closing ? (
        <>
          <span aria-hidden className={spinnerRing} />
          Closing
        </>
      ) : armed ? (
        "Confirm close"
      ) : (
        "Close"
      )}
    </button>
  );
}

function ResolveWithAgentButton({ onResolve }: { onResolve: () => Promise<unknown> }) {
  const [starting, setStarting] = useState(false);
  return (
    <button
      type="button"
      className={btnEmber}
      data-testid="resolve-conflicts-with-agent"
      disabled={starting}
      onClick={() => {
        if (starting) return;
        setStarting(true);
        onResolve()
          .catch((err) => toast.failure("Couldn't hand the conflicts to an agent", err))
          .finally(() => setStarting(false));
      }}
    >
      {starting ? (
        <>
          <span aria-hidden className={spinnerRing} />
          Starting agent
        </>
      ) : (
        "Resolve with agent"
      )}
    </button>
  );
}

function StrategyPicker({
  value,
  onPick,
  disabled,
}: {
  value: string;
  onPick: (id: string) => void;
  disabled: boolean;
}) {
  const label = MERGE_STRATEGIES.find((s) => s.id === value)?.label ?? "Squash";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button type="button" className={btnQuiet} data-testid="merge-strategy-picker">
          {label} <ChevronDown className="size-3.5" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-28">
        {MERGE_STRATEGIES.map((strategy) => (
          <DropdownMenuItem
            key={strategy.id}
            onSelect={() => onPick(strategy.id)}
            className={cn(strategy.id === value && "font-semibold")}
          >
            {strategy.label}
            {strategy.id === value && <Check className="ml-auto size-3.5" aria-hidden />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ReviewerBar({
  draftKey,
  submitting,
  canRequestChanges,
  canApprove,
  canComment,
  onSubmitReview,
}: ActionBarProps) {
  const [text, setText] = useState(() => getReviewDraft(draftKey));
  const [expanded, setExpanded] = useState(() => getReviewDraft(draftKey).length > 0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const lastKey = useRef(draftKey);
  useEffect(() => {
    if (lastKey.current === draftKey) return;
    lastKey.current = draftKey;
    const next = getReviewDraft(draftKey);
    setText(next);
    setExpanded(next.length > 0);
  }, [draftKey]);

  const update = (value: string) => {
    setText(value);
    setReviewDraft(draftKey, value);
  };

  const needsWords = (event: string) => reviewBodyRequirement(event, text);

  const submit = (event: string) => {
    if (needsWords(event)) {
      setExpanded(true);
      textareaRef.current?.focus();
      return;
    }
    setLastVerdict(draftKey, event);
    onSubmitReview(event, text);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      submit(getLastVerdict(draftKey));
    }
  };

  if (!canComment && !canApprove && !canRequestChanges) return null;

  return (
    <div className="flex flex-col gap-2">
      {expanded ? (
        <textarea
          ref={textareaRef}
          autoFocus
          value={text}
          rows={3}
          placeholder="Leave a review…"
          onChange={(e) => update(e.target.value)}
          onKeyDown={onKeyDown}
          data-testid="review-composer"
          className={cn(
            "w-full resize-y rounded-md border border-line-strong bg-background px-2.5 py-2 leading-relaxed text-foreground outline-none placeholder:text-subtle-foreground focus-visible:ring-2 focus-visible:ring-ring/60",
            tzBody,
          )}
        />
      ) : (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          data-testid="review-composer-collapsed"
          className={cn(
            "rounded-md border border-line-strong bg-background px-2.5 py-2 text-left text-subtle-foreground",
            tzBody,
          )}
        >
          Leave a review… <Kbd>{modEnterLabel()}</Kbd>
        </button>
      )}
      <div className="flex items-center gap-2">
        <span className="flex-1" />
        {canApprove && (
          <button
            type="button"
            className={btnGreenTint}
            data-testid="verdict-approve"
            onClick={() => submit("approve")}
            disabled={submitting}
          >
            {submitting ? "Sending" : "Approve"}
          </button>
        )}
        {canRequestChanges && (
          <button
            type="button"
            className={btnCard}
            data-testid="verdict-request-changes"
            onClick={() => submit("request-changes")}
            disabled={submitting || !!needsWords("request-changes")}
            title={needsWords("request-changes") ?? undefined}
          >
            Request changes
          </button>
        )}
        {canComment && (
          <button
            type="button"
            className={btnCard}
            data-testid="review-primary-action"
            onClick={() => submit("comment")}
            disabled={submitting || !!needsWords("comment")}
            title={needsWords("comment") ?? undefined}
          >
            Comment
          </button>
        )}
      </div>
    </div>
  );
}
