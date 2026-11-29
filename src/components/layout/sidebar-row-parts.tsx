import { Layers } from "lucide-react";
import { cn } from "@/lib/utils";
import { openExternalUrl } from "@/lib/open-url";
import {
  STATUS_VOCABULARY,
  StatusSymbol,
  statusKind,
  type StatusKind,
} from "@/components/ui/status-indicator";
import { ProviderLogoStack } from "@/components/ui/provider-logo-stack";
import {
  normalizePrState,
  PrStatusIcon,
  prStatusRecededCardHoverClass,
  prStatusTextClass,
} from "@/components/github/pr-status-icon";
import { providerForWorkspace, providerRef } from "@/lib/source-control";
import {
  isSingleStack,
  prSetLabel,
  prSetSummary,
  workspacePrs,
} from "@/lib/workspace-prs";
import type { ActivePaneStatus, AgentChatProviderKind, WorkspaceSnapshot } from "@/tauri/types";

/** The pieces of a two-line workspace row that the Activity and Projects
 *  views share. A row that uses them names its root `group/card`, so the
 *  receded badges light up under the pointer. */

/** The vocabulary kind for a pane status, or Idle when nothing runs. */
export function rowStatusKind(status: ActivePaneStatus | null): StatusKind {
  return status ? statusKind(status) : "idle";
}

/** The fill for a project tag without a colour of its own. Its default
 *  (`bg-sel`) is the very fill a hovered, selected or highlighted row takes,
 *  so on that row the chip would disappear; an ink alpha stays a step off
 *  whatever fill it sits on. Pass it as the tag's `className`. */
export const PROJECT_TAG_FILL = "bg-surface-3";

/** The line of shelf toggles at the foot of either sidebar view. It sticks to
 *  the bottom of the scroller over the rows, so a short fade above it lets a
 *  row passing underneath dissolve instead of being cut in half. */
export const SHELF_TOGGLE_LINE = cn(
  "sticky bottom-0 z-[1] -mx-2 flex flex-wrap items-center gap-x-1 gap-y-0.5 bg-sidebar px-2 pt-2 pb-1.5",
  "before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-3 before:bg-linear-to-t before:from-sidebar before:to-transparent",
);

/** Restores a receded badge under the pointer or keyboard focus. */
export const RESTORE_ON_ROW_HOVER =
  "group-hover/card:opacity-100 group-focus-within/card:opacity-100";

/** The status, symbol and word, at the start of a row's second line. The word
 *  keeps its tone and weight on a dim row: it is the one thing a background
 *  row still has to say. */
export function RowStatus({
  status,
  starting = false,
}: {
  status: ActivePaneStatus | null;
  /** A just-created workspace whose agent has not reported yet. */
  starting?: boolean;
}) {
  const kind = rowStatusKind(status);
  const definition = STATUS_VOCABULARY[kind];
  const showStarting = starting && status === null;
  const isWorking = status === "working";
  return (
    <span
      data-row-status={showStarting ? "starting" : kind}
      data-workspace-working-icon={isWorking ? "" : undefined}
      className={cn("flex shrink-0 items-center gap-1.5", definition.tone)}
    >
      <StatusSymbol status={showStarting ? "working" : kind} labelled={false} />
      {isWorking ? (
        // Only the stable word sits in the live region. A ticking time beside
        // it would make a screen reader repeat this row while the user is
        // working elsewhere.
        <span role="status" className={definition.weight}>
          {definition.word}
        </span>
      ) : showStarting ? (
        <span role="status" className="shimmer font-semibold text-foreground">
          Starting
        </span>
      ) : (
        <span className={definition.weight}>{definition.word}</span>
      )}
    </span>
  );
}

/** Lines added and removed, in mono, for a finished row. */
export function RowDiff({ workspace }: { workspace: WorkspaceSnapshot }) {
  const added = workspace.git_additions;
  const removed = workspace.git_deletions;
  if (added <= 0 && removed <= 0) return null;
  const label = `${added} ${added === 1 ? "line" : "lines"} added, ${removed} removed`;
  return (
    <span
      role="img"
      title={label}
      aria-label={label}
      className="shrink-0 font-mono text-caption tabular-nums"
    >
      {added > 0 && <span className="text-ok">+{added}</span>}
      {added > 0 && removed > 0 && " "}
      {removed > 0 && <span className="text-bad">−{removed}</span>}
    </span>
  );
}

/** The row's pull request: its number, a draft or closed glyph, or for a
 *  single stack the stack glyph and its size. Opens the PR on click. */
export function RowPr({
  workspace,
  receded,
}: {
  workspace: WorkspaceSnapshot;
  receded: boolean;
}) {
  // The workspace's whole PR set, not just the scalar head: an agent handed a
  // multi-part plan lands a branch and a PR per concern. `state` is the set's
  // aggregate, so a stack with open work left still reads as open.
  const prs = workspacePrs(workspace);
  const summary = prSetSummary(prs);
  // A stored state with no number is a real, if odd, association: the badge
  // renders as an icon alone, because a PR without a number cannot be opened.
  const prState = summary.state ?? normalizePrState(workspace.pr_state);
  if (!prState) return null;
  const primaryPr = prs[0] ?? null;
  const extra = summary.total - 1;
  const stack = isSingleStack(prs);
  const provider = providerForWorkspace(workspace);
  const open = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (primaryPr?.url) void openExternalUrl(primaryPr.url, { event: e });
  };
  return (
    <button
      type="button"
      data-row-pr
      onClick={open}
      onAuxClick={(e) => {
        if (e.button === 1) open(e);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") e.stopPropagation();
      }}
      disabled={!primaryPr?.url}
      aria-label={prSetLabel(provider, prs, summary, prState)}
      className={cn(
        "flex shrink-0 items-center gap-0.5 rounded-sm font-mono text-caption tabular-nums transition-colors duration-150",
        receded
          ? cn("text-subtle-foreground", prStatusRecededCardHoverClass(prState))
          : prStatusTextClass(prState),
        primaryPr?.url
          ? "hover:underline hover:underline-offset-2"
          : // `cursor-default`, not `pointer-events-none`: the badge is
            // already `disabled`, so it swallows the click instead of handing
            // it to the row.
            "cursor-default",
      )}
    >
      {stack ? (
        <>
          <Layers aria-hidden data-pr-stack-icon className="size-3 shrink-0" />
          <span>{summary.total}</span>
        </>
      ) : (
        <>
          <PrStatusIcon
            state={prState}
            size={3}
            className={cn("shrink-0", receded && "text-current")}
          />
          {primaryPr && <span>{providerRef(provider, primaryPr.number)}</span>}
          {/* The rest of the set, as `+8` rather than a total: the number
              beside it is a specific PR. */}
          {extra > 0 && <span className="text-subtle-foreground">+{extra}</span>}
        </>
      )}
    </button>
  );
}

/** The provider logos at the end of a row, quieter on a dim row. */
export function RowLogos({
  providers,
  receded,
}: {
  providers: readonly AgentChatProviderKind[];
  receded: boolean;
}) {
  return (
    <ProviderLogoStack
      providers={providers}
      className={cn(
        "transition-opacity duration-150",
        receded && cn("opacity-60", RESTORE_ON_ROW_HOVER),
      )}
    />
  );
}
