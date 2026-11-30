import { useState } from "react";
import { cn } from "@/lib/utils";
import { toast } from "@/lib/toast";
import { requestPrReview } from "@/tauri/commands";
import type { PullRequestInfo } from "@/tauri/types";
import { Clock } from "lucide-react";
import { Eyebrow } from "@/components/ui/eyebrow";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { btnCard, btnEmber, tzBody, tzMeta, tzMetaNum } from "./review-ui";

/** Verdict → label + tone. GitLab never produces CHANGES_REQUESTED. */
const VERDICT: Record<string, { label: string; className: string; kind?: "done" | "failed" }> = {
  APPROVED: { label: "Approved", className: "text-ok", kind: "done" },
  CHANGES_REQUESTED: { label: "Changes requested", className: "text-bad", kind: "failed" },
  COMMENTED: { label: "Commented", className: "text-subtle-foreground" },
  DISMISSED: { label: "Dismissed", className: "text-subtle-foreground" },
  PENDING: { label: "Pending", className: "text-subtle-foreground" },
};

interface Props {
  pr: PullRequestInfo;
  cwd: string;
  /** False on hosts with no adapter — the row is then not rendered at
   *  all rather than drawn as a control that can't work. */
  canRequestReview: boolean;
  onRequested: () => void;
}

export function ReviewReviewers({ pr, cwd, canRequestReview, onRequested }: Props) {
  const [showInput, setShowInput] = useState(false);
  const [username, setUsername] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const reviewed = pr.latest_reviews.filter((r) => r.state !== "PENDING");
  const pending = pr.review_requests;
  const hasAnyone = reviewed.length > 0 || pending.length > 0;

  const submit = async () => {
    const name = username.trim();
    if (!name || submitting) return;
    setSubmitting(true);
    try {
      await requestPrReview(cwd, pr.number, name);
      setUsername("");
      setShowInput(false);
      onRequested();
      toast.success(`Requested a review from ${name}`);
    } catch (err) {
      // The name stays in the field — a typo is worth correcting, not
      // retyping.
      toast.failure(`Couldn't request a review from ${name}`, err);
    } finally {
      setSubmitting(false);
    }
  };

  if (hasAnyone) {
    return (
      <div className="flex flex-col gap-2" data-testid="review-reviewers">
        <Eyebrow>Reviewers</Eyebrow>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-1.5">
          {reviewed.map((review) => {
            const verdict = VERDICT[review.state] ?? VERDICT.COMMENTED;
            return (
              <span key={review.author} className="flex items-center gap-2">
                <span className={cn("text-foreground", tzMetaNum)}>{review.author}</span>
                <span className={cn("flex items-center gap-1", tzMeta, verdict.className)}>
                  {verdict.kind && <StatusSymbol status={verdict.kind} size="sm" labelled={false} />}
                  {verdict.label}
                </span>
              </span>
            );
          })}
          {pending.map((login) => (
            <span key={login} className="flex items-center gap-2">
              <span className={cn("text-foreground", tzMetaNum)}>{login}</span>
              <span className={cn("flex items-center gap-1 text-subtle-foreground", tzMeta)}>
                <Clock className="size-3" aria-hidden />
                Pending
              </span>
            </span>
          ))}
        </div>
      </div>
    );
  }

  // Absence is the action: an unreviewed PR's reviewers line is the one
  // place a Request review button belongs.
  return (
    <div
      className="flex flex-col gap-2"
      data-testid="review-reviewers"
    >
      <Eyebrow>Reviewers</Eyebrow>
      <div className="flex items-center gap-2">
        <span className={cn("flex-1 text-muted-foreground", tzBody)}>
          Nobody is reviewing this yet
        </span>
        {canRequestReview && !showInput && (
          <button
            type="button"
            className={btnCard}
            onClick={() => setShowInput(true)}
            data-testid="request-review"
          >
            Request review
          </button>
        )}
      </div>
      {showInput && (
        <div className="flex items-center gap-1.5">
          <input
            autoFocus
            value={username}
            placeholder="username"
            onChange={(e) => setUsername(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submit();
              if (e.key === "Escape") setShowInput(false);
            }}
            className={cn(
              "h-8 min-w-0 flex-1 rounded-md border border-line-strong bg-popover px-2.5 text-foreground outline-none placeholder:text-subtle-foreground focus-visible:ring-2 focus-visible:ring-ring/60",
              tzBody,
            )}
            data-testid="request-review-input"
          />
          <button
            type="button"
            className={btnEmber}
            onClick={() => void submit()}
            data-testid="request-review-submit"
          >
            {submitting ? "Requesting" : "Request"}
          </button>
        </div>
      )}
    </div>
  );
}
