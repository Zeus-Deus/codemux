import { useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  btnCard,
  btnCardStrong,
  btnEmberSolid,
  reviewBodyRequirement,
  tzBody,
  tzBodyLg,
  tzMeta,
  tzMetaNum,
  tzPanelHeader,
} from "./review-ui";
import { rangeLabel } from "./review-code-tab";
import { setLastVerdict, setReviewDraft, type DraftKey, type LineDraft } from "./pr-drafts";

export interface VerdictOption {
  id: string;
  label: string;
}

const VERDICTS: VerdictOption[] = [
  { id: "comment", label: "Comment" },
  { id: "approve", label: "Approve" },
  { id: "request-changes", label: "Request changes" },
];

interface Props {
  open: boolean;
  prNumber: number;
  draftKey: DraftKey;
  drafts: LineDraft[];
  initialBody: string;
  initialVerdict: string;
  canRequestChanges: boolean;
  canApprove: boolean;
  canComment?: boolean;
  submitting: boolean;
  blockedReason: string | null;
  onReanchor: () => void;
  onCancel: () => void;
  onSubmit: (verdict: string, body: string) => void;
}

export function ReviewSubmitSheet({
  open,
  prNumber,
  draftKey,
  drafts,
  initialBody,
  initialVerdict,
  canRequestChanges,
  canApprove,
  canComment = true,
  submitting,
  blockedReason,
  onReanchor,
  onCancel,
  onSubmit,
}: Props) {
  // Rendered from the declarations, so the sheet and the action bar
  // cannot disagree about which verdicts this host has.
  const options = VERDICTS.filter(
    (v) =>
      (v.id !== "comment" || canComment) &&
      (v.id !== "request-changes" || canRequestChanges) &&
      (v.id !== "approve" || canApprove),
  );

  const [verdict, setVerdict] = useState(() =>
    options.some((v) => v.id === initialVerdict) ? initialVerdict : options[0]?.id ?? "",
  );
  const [body, setBody] = useState(initialBody);

  const editBody = (value: string) => {
    setBody(value);
    setReviewDraft(draftKey, value);
  };

  const pickVerdict = (id: string) => {
    setVerdict(id);
    setLastVerdict(draftKey, id);
  };

  const bodyRequirement = reviewBodyRequirement(verdict, body);
  const blocked = blockedReason ?? bodyRequirement;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !submitting) onCancel();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="gap-0 p-0 sm:max-w-md"
        data-testid="submit-sheet"
        data-review-submit
      >
        <div className="flex items-center gap-2 px-3.5 pb-2.5 pt-3">
          <DialogTitle className={cn("flex-1 font-semibold", tzPanelHeader)}>
            Submit review on #{prNumber}
          </DialogTitle>
          <div className="flex gap-0.5" role="radiogroup" aria-label="Verdict">
            {options.map((option) => (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={verdict === option.id}
                data-testid={`verdict-option-${option.id}`}
                onClick={() => pickVerdict(option.id)}
                className={cn(
                  "rounded-control px-2.5 py-1.5 transition-colors duration-100",
                  tzBody,
                  verdict === option.id
                    ? "bg-sel font-semibold text-foreground"
                    : "text-muted-foreground hover:bg-sel hover:text-foreground",
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-2.5 px-3.5 py-3">
          <textarea
            rows={3}
            value={body}
            placeholder="Anything to say about the review as a whole…"
            onChange={(e) => editBody(e.target.value)}
            data-testid="submit-sheet-body"
            className={cn(
              "w-full resize-y rounded-md border-0 bg-background px-2.5 py-2 leading-relaxed text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/60",
              tzBodyLg,
            )}
          />

          {drafts.length > 0 && (
            <>
              <p
                className={cn(
                  "font-medium text-muted-foreground",
                  tzMeta,
                )}
              >
                {drafts.length === 1 ? "1 note" : `${drafts.length} notes`}
              </p>
              <ul className="flex max-h-56 flex-col gap-2 overflow-auto" data-testid="submit-sheet-notes">
                {drafts.map((note) => (
                  <li key={note.id} className={cn("flex gap-2 leading-snug", tzBody)}>
                    <span className={cn("shrink-0 font-mono text-muted-foreground", tzMeta)}>
                      {note.path}:{rangeLabel(note.startLine, note.line).replace(/^lines? /, "")}
                    </span>
                    <span className="min-w-0 flex-1 text-foreground">{note.body}</span>
                    {note.status === "unanchored" && (
                      <span className={cn("shrink-0 font-semibold text-needs-you", tzMeta)}>
                        unanchored
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>

        {blocked && (
          <p
            data-testid={
              blockedReason ? "submit-blocked-reason" : "submit-body-required"
            }
            className={cn(
              "mx-3.5 rounded-md bg-needs-you-soft px-3 py-2.5 leading-snug text-foreground",
              tzBody,
            )}
          >
            {blocked}
          </p>
        )}

        <div className="flex items-center gap-2 px-3.5 py-2.5">
          <span className={cn("flex-1 text-muted-foreground", tzMetaNum)}>
            {drafts.length > 0 && "Sent as one request — all of it, or none of it."}
          </span>
          <button type="button" className={btnCard} onClick={onCancel} disabled={submitting}>
            Cancel
          </button>
          {blockedReason ? (
            <button
              type="button"
              className={btnCardStrong}
              data-testid="submit-reanchor"
              onClick={onReanchor}
            >
              Re-anchor
            </button>
          ) : (
            <button
              type="button"
              className={btnEmberSolid}
              data-testid="submit-review-confirm"
              disabled={submitting || !verdict || bodyRequirement != null}
              onClick={() => onSubmit(verdict, body)}
            >
              {submitting ? "Sending" : "Submit review"}
            </button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
