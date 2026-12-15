import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { DiffUnifiedView } from "@/components/diff/DiffUnifiedView";
import { DiffSplitView } from "@/components/diff/DiffSplitView";
import type { DiffSelection } from "@/components/diff/diff-row";
import {
  changedLines,
  ignoreWhitespace,
  isLargeFile,
  isRenderable,
  type PrDiffFile,
} from "@/lib/pr-diff";
import { groupDigits, tzBody, tzMeta, tzMetaNum } from "./review-ui";
import { getDiffFileState } from "@/stores/settings-store";
import type { DiffLayout } from "./pr-drafts";

interface Props {
  file: PrDiffFile;
  layout: DiffLayout;
  wrap?: boolean;
  hideWhitespace: boolean;
  viewed: boolean;
  onToggleViewed: () => void;
  selection?: DiffSelection;
  /** Notes pending on this file — shown on the header while collapsed,
   *  so marking a file viewed never hides that you wrote something. */
  pendingNotes: number;
  /** Force the body open (the re-anchor flow scrolls here). */
  forceOpen?: boolean;
  /** The header's chevron folded the file; lets the owner stop forcing
   *  it open. */
  onCollapse?: () => void;
}

/**
 * One file of the diff.
 *
 * Collapsing is the header's whole job: a PR is read file by file, and
 * the ones you've decided about should stop taking vertical space
 * without leaving the list.
 */
export function ReviewCodeFile({
  file,
  layout,
  wrap,
  hideWhitespace,
  viewed,
  onToggleViewed,
  selection,
  pendingNotes,
  forceOpen = false,
  onCollapse,
}: Props) {
  // Settings → Git → Diffs decides whether files start open; the header
  // toggle still flips each one.
  const [manuallyCollapsed, setManuallyCollapsed] = useState(
    () => getDiffFileState() === "collapsed",
  );
  // Numbers, not vibes: a 2,000-line file is opened on request, not by
  // default — otherwise the file you came to read is ten screens down.
  const [loadedAnyway, setLoadedAnyway] = useState(false);

  // Viewed folds a file away, but its chevron can still open it: checking
  // one line again must not cost the Viewed mark. Marking or unmarking
  // starts the file folded or open by its own state again.
  const [openWhileViewed, setOpenWhileViewed] = useState(false);
  const [viewedSeen, setViewedSeen] = useState(viewed);
  if (viewedSeen !== viewed) {
    setViewedSeen(viewed);
    setOpenWhileViewed(false);
  }

  const collapsed = !forceOpen && (viewed ? !openWhileViewed : manuallyCollapsed);
  const renderable = isRenderable(file);
  const large = isLargeFile(file);
  const changed = changedLines(file);

  const lines = hideWhitespace ? ignoreWhitespace(file.lines) : file.lines;

  return (
    <section
      data-testid="code-file"
      data-file-path={file.path}
      data-viewed={viewed ? "true" : undefined}
      className="pb-3 last:pb-0"
    >
      {/* Chevron, then the path immediately beside it — the two things
          you scan a file list by sit together on the left, and the
          numbers and the Viewed toggle collect on the right. The path
          used to take the whole free width, and because it truncates
          from the left (`dir="rtl"`) that pushed the text itself to the
          far right, where it read as part of the stats cluster. It now
          shrinks to its content and an empty span holds the gap. */}
      <div className="flex items-center gap-2 bg-popover px-3 py-2">
        <button
          type="button"
          aria-label={collapsed ? `Expand ${file.path}` : `Collapse ${file.path}`}
          aria-expanded={!collapsed}
          // Set from what is shown, not toggled: a file held open by
          // `forceOpen` can already be marked collapsed underneath, and a
          // toggle would then unfold it while the label says Collapse. A
          // viewed file folds through its own open state, so it keeps its
          // Viewed mark.
          onClick={() => {
            if (collapsed) {
              if (viewed) setOpenWhileViewed(true);
              else setManuallyCollapsed(false);
              return;
            }
            if (viewed) setOpenWhileViewed(false);
            else setManuallyCollapsed(true);
            onCollapse?.();
          }}
          className="shrink-0 text-muted-foreground hover:text-foreground"
        >
          {collapsed ? (
            <ChevronRight className="size-3.5" />
          ) : (
            <ChevronDown className="size-3.5" />
          )}
        </button>
        <span
          data-testid="code-file-path"
          className={cn("min-w-0 shrink truncate text-left font-mono text-foreground", tzBody)}
          title={file.path}
          dir="rtl"
        >
          {file.path}
        </span>
        {file.status !== "modified" && (
          <span className={cn("shrink-0 text-muted-foreground", tzMeta)}>{file.status}</span>
        )}
        {pendingNotes > 0 && (
          <span
            data-testid="file-pending-count"
            className={cn(
              "flex shrink-0 items-center gap-1 rounded-sm bg-sel px-1.5 py-0.5 font-semibold text-foreground",
              tzMeta,
            )}
          >
            {pendingNotes} pending
          </span>
        )}
        <span className="flex-1" />
        <span className={cn("shrink-0 font-mono text-ok", tzMetaNum)}>
          +{groupDigits(file.additions)}
        </span>
        <span className={cn("shrink-0 font-mono text-bad", tzMetaNum)}>
          −{groupDigits(file.deletions)}
        </span>
        <button
          type="button"
          data-testid="viewed-toggle"
          aria-pressed={viewed}
          onClick={onToggleViewed}
          className={cn(
            "shrink-0 rounded-sm border-0 px-2 py-0.5 transition-colors duration-150",
            tzMetaNum,
            viewed
              ? "bg-ok-soft font-semibold text-ok"
              : "bg-transparent text-muted-foreground hover:bg-sel hover:text-foreground",
          )}
        >
          Viewed
        </button>
      </div>

      {!collapsed &&
        (!renderable ? (
          <p
            data-testid="file-not-rendered"
            className={cn("px-3 py-2.5 text-muted-foreground", tzBody)}
          >
            {file.binary ? "Binary file" : "Generated file"} — not shown. Nothing here
            reads line by line.
          </p>
        ) : large && !loadedAnyway ? (
          <div
            data-testid="file-too-large"
            className={cn(
              "flex items-center gap-2 px-3 py-2.5 text-muted-foreground",
              tzBody,
            )}
          >
            <span className="flex-1">
              {groupDigits(changed)} changed lines — large enough to bury the rest of
              the diff.
            </span>
            <button
              type="button"
              data-testid="load-anyway"
              onClick={() => setLoadedAnyway(true)}
              className={cn(
                "shrink-0 rounded-sm bg-transparent px-2.5 py-1 font-medium text-foreground shadow-[inset_0_0_0_1px_var(--color-line-strong)] hover:bg-sel",
                tzMetaNum,
              )}
            >
              Load anyway
            </button>
          </div>
        ) : layout === "split" ? (
          <DiffSplitView lines={lines} selection={selection} flow />
        ) : (
          <DiffUnifiedView lines={lines} selection={selection} wrap={wrap} flow />
        ))}
    </section>
  );
}
