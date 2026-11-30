import { memo, useState } from "react";
import {
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { toast } from "@/lib/toast";
import { checkOutPr } from "@/lib/pr-checkout";
import { providerRef, type ProviderPresentation } from "@/lib/source-control";
import type { PrRow as PrRowData } from "@/lib/pr-overview";
import { groupDigits, shortAge } from "@/components/workspace/review/review-ui";
import { StatusSymbol, type StatusKind } from "@/components/ui/status-indicator";

/** "5m" — the list has room for a magnitude, not a sentence. */
function compactAge(iso: string | null): string | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  return shortAge(Date.now() - then);
}

/**
 * The pull request's own state beside its number: open, draft, merged or
 * closed. Quiet ink — the status word carries the colour.
 */
function StateGlyph({ row }: { row: PrRowData }) {
  const state = row.state?.toUpperCase();
  const [Icon, label] =
    state === "MERGED"
      ? [GitMerge, "Merged"]
      : state === "CLOSED"
        ? [GitPullRequestClosed, "Closed"]
        : row.is_draft
          ? [GitPullRequestDraft, "Draft"]
          : [GitPullRequest, "Open"];
  return <Icon aria-label={label} className="size-3 shrink-0" />;
}

interface StateLabel {
  text: string;
  kind: StatusKind;
  /** Ink and weight of the word. */
  className: string;
}

/**
 * The state that decides what to do next, as a status word: something is
 * blocking, it is ready, or it is finished.
 */
function stateLabel(row: PrRowData): StateLabel | null {
  const state = row.state?.toUpperCase();
  if (state === "MERGED") {
    return { text: "Merged", kind: "done", className: "font-medium text-foreground" };
  }
  if (state === "CLOSED") {
    return { text: "Closed", kind: "idle", className: "font-medium text-subtle-foreground" };
  }
  if (row.is_draft) return null; // the Draft word says it instead
  if (row.review_decision === "CHANGES_REQUESTED") {
    return { text: "Changes requested", kind: "needs-you", className: "font-semibold text-needs-you" };
  }
  // "Ready to merge" is a claim about CI as well as about approval, so
  // it waits for CI to have said something. Before the stats land the
  // row simply shows no label — an approved pull request whose build is
  // about to come back red must not be called ready in the meantime.
  if (row.review_decision === "APPROVED" && row.checks != null && row.checks !== "failing") {
    return { text: "Ready to merge", kind: "done", className: "font-medium text-ok" };
  }
  return null;
}

const CHECKS: Record<string, { kind: StatusKind; word: string; className: string }> = {
  pending: { kind: "working", word: "Checks running", className: "font-medium text-foreground" },
  failing: { kind: "failed", word: "Checks failing", className: "font-medium text-bad" },
  passing: { kind: "done", word: "Checks passing", className: "text-muted-foreground" },
};

/**
 * The CI verdict, as symbol and word when it is the row's only status, or
 * as the symbol alone beside a review state.
 *
 * A draft shows nothing whatever CI says: a draft is not asking for a
 * verdict yet, and a green check on one reads as "ready".
 *
 * `checks === null` is the row painting before its rollup has arrived.
 * It gets a quiet placeholder — not a colour and not a spinner, because
 * a spinner would claim CI is running and a colour would claim a verdict.
 * `"none"` is the host's answer that this pull request runs no checks,
 * and renders nothing: there is no verdict to show.
 */
function ChecksStatus({
  checks,
  draft,
  symbolOnly,
}: {
  checks: string | null;
  draft: boolean;
  symbolOnly: boolean;
}) {
  if (draft) return null;
  if (checks == null) {
    return (
      <span
        aria-hidden
        data-state="unknown"
        title="Checks are still loading"
        className="size-2 shrink-0 rounded-full bg-line-strong"
      />
    );
  }
  const entry = CHECKS[checks];
  if (!entry) return null;
  if (symbolOnly) {
    return (
      <span
        role="img"
        aria-label={entry.word}
        title={entry.word}
        data-state={checks}
        className="flex shrink-0"
      >
        <StatusSymbol status={entry.kind} size="sm" labelled={false} />
      </span>
    );
  }
  return (
    <span
      data-state={checks}
      className={cn("flex shrink-0 items-center gap-1.5", entry.className)}
    >
      <StatusSymbol status={entry.kind} size="sm" labelled={false} />
      {entry.word}
    </span>
  );
}

/** The host mark: lighter for GitHub, stronger for GitLab — at this size the
 *  difference is all it has to carry. */
function HostMark({ kind }: { kind: string }) {
  return (
    <span
      aria-hidden
      data-testid={`host-mark-${kind}`}
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        kind === "gitlab" ? "bg-muted-foreground" : "bg-line-strong",
      )}
    />
  );
}

export interface PrRowProps {
  row: PrRowData;
  provider: ProviderPresentation;
  selected: boolean;
  /** The row the keyboard is on — it shows its action like a hover. */
  focused: boolean;
  /** Rule 03: the poll wanted to move this row and was held off. */
  moved: boolean;
  /** Workspace already standing on this branch, when there is one. */
  existingWorkspaceId: string | null;
  /** One-line density, for the folded Watching group. */
  dense?: boolean;
  onSelect: () => void;
}

function PrRowImpl({
  row,
  provider,
  selected,
  focused,
  moved,
  existingWorkspaceId,
  dense = false,
  onSelect,
}: PrRowProps) {
  const [busy, setBusy] = useState(false);
  const age = compactAge(row.updated_at);
  const label = stateLabel(row);

  const checkOut = (event: React.MouseEvent) => {
    event.stopPropagation();
    if (busy) return;
    setBusy(true);
    checkOutPr({
      projectRoot: row.projectRoot,
      headBranch: row.head_branch,
      prNumber: row.number,
      existingWorkspaceId,
    })
      .catch((err) => toast.failure("Couldn't check out the pull request", err))
      .finally(() => setBusy(false));
  };

  const ref = providerRef(provider, row.number);
  const rowTone = selected ? "bg-sel" : "hover:bg-sel";

  if (dense) {
    return (
      <div
        role="option"
        aria-selected={selected}
        data-testid={`pr-row-${row.projectRoot}-${row.number}`}
        data-focused={focused}
        onClick={onSelect}
        className={cn(
          "group flex h-8 cursor-pointer items-center gap-2.5 rounded-control px-2 text-body-sm transition-colors duration-150",
          rowTone,
        )}
      >
        <span className="flex shrink-0 items-center gap-1 font-mono text-caption tabular-nums text-subtle-foreground">
          <StateGlyph row={row} />
          {ref}
        </span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{row.title}</span>
        {moved && <MovedMark />}
        <span className="shrink-0 text-label text-subtle-foreground">{row.author}</span>
        {age && (
          <span className="w-8 shrink-0 text-right text-caption tabular-nums text-subtle-foreground">
            {age}
          </span>
        )}
      </div>
    );
  }

  const diff = (row.additions ?? 0) + (row.deletions ?? 0) > 0;

  return (
    <div
      role="option"
      aria-selected={selected}
      data-testid={`pr-row-${row.projectRoot}-${row.number}`}
      data-focused={focused}
      onClick={onSelect}
      className={cn(
        "group relative flex cursor-pointer flex-col gap-0.75 rounded-control p-2 transition-colors duration-150",
        rowTone,
      )}
    >
      {/* Titles never wrap: a two-line title pushes the row below it off
          the fold and makes every row a different height. */}
      <div
        className={cn(
          "flex min-w-0 items-baseline gap-2",
          row.head_branch && "group-hover:pr-12 group-data-[focused=true]:pr-12",
        )}
      >
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-body-sm",
            row.is_draft ? "text-subtle-foreground" : "font-semibold text-foreground",
          )}
          title={row.title}
        >
          {row.title}
        </span>
        {moved && <MovedMark />}
        {age && (
          <span
            className={cn(
              "shrink-0 text-caption tabular-nums text-subtle-foreground",
              row.head_branch && "group-hover:invisible group-data-[focused=true]:invisible",
            )}
          >
            {age}
          </span>
        )}
      </div>

      {/* The action floats over the end of the title line, revealed by
          visibility rather than inserted: hovering changes no layout, so
          running the pointer down the list doesn't make rows twitch. */}
      <span
        data-testid="pr-row-action-slot"
        className="absolute right-2 top-1.5 flex justify-end"
      >
        {row.head_branch && (
          <button
            type="button"
            data-testid="pr-row-checkout"
            disabled={busy}
            // Nothing to tab to while it is invisible.
            tabIndex={-1}
            onClick={checkOut}
            className={cn(
              "invisible h-5 shrink-0 rounded-sm px-2 text-caption font-medium text-foreground ring-1 ring-line-strong ring-inset",
              "transition-colors duration-100 hover:bg-sel disabled:text-subtle-foreground",
              "group-hover:visible group-data-[focused=true]:visible",
            )}
          >
            {existingWorkspaceId ? "Switch" : "Check out"}
          </button>
        )}
      </span>

      <div className="flex min-w-0 items-center gap-2 text-label text-subtle-foreground">
        {/* A closed or merged draft reads as closed or merged: where it
            ended up says more than what it was. */}
        {row.is_draft && !label ? (
          <span className="flex shrink-0 items-center gap-1.5 font-medium">
            <StatusSymbol status="idle" size="sm" labelled={false} />
            Draft
          </span>
        ) : label ? (
          <>
            <span
              data-testid="pr-row-state-label"
              className={cn("flex shrink-0 items-center gap-1.5", label.className)}
            >
              <StatusSymbol status={label.kind} size="sm" labelled={false} />
              {label.text}
            </span>
            {row.checks !== "passing" && (
              <ChecksStatus checks={row.checks} draft={false} symbolOnly />
            )}
          </>
        ) : (
          <ChecksStatus checks={row.checks} draft={false} symbolOnly={false} />
        )}
        <span className="flex shrink-0 items-center gap-1 font-mono text-caption tabular-nums">
          <StateGlyph row={row} />
          {ref}
        </span>
        <HostMark kind={row.providerKind} />
        <span className="min-w-0 flex-1 truncate">
          {row.repo}
          {row.author && ` · ${row.author}`}
          {existingWorkspaceId && " · checked out"}
        </span>
        {diff && (
          <span className="flex shrink-0 items-baseline gap-1 font-mono text-caption tabular-nums">
            {row.additions != null && row.additions > 0 && (
              <span className="text-ok">+{groupDigits(row.additions)}</span>
            )}
            {row.deletions != null && row.deletions > 0 && (
              <span className="text-bad">−{groupDigits(row.deletions)}</span>
            )}
          </span>
        )}
      </div>
    </div>
  );
}

/** The quiet mark rule 03 asks for: this row changed while you were
 *  reading, and its new position is waiting. */
function MovedMark() {
  return (
    <span
      data-testid="pr-row-moved"
      title="Updated — the list will re-sort when you're done"
      className="size-1.5 shrink-0 self-center rounded-full bg-muted-foreground"
    />
  );
}

// The list re-renders on every 30s poll and on every keyboard move;
// without this each of those walks all 50 rows.
export const PrRow = memo(PrRowImpl);
