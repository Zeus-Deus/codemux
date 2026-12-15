import { useRef, useCallback, useImperativeHandle, forwardRef, Fragment } from "react";
import type { DiffLine } from "@/lib/diff-parser";
import { cn } from "@/lib/utils";
import {
  diffRowStyle,
  lineNumberOn,
  sideOf,
  SELECTED_NUMBER_CLASS,
  SELECTED_ROW_CLASS,
  type DiffSelection,
} from "./diff-row";

interface Props {
  lines: DiffLine[];
  selection?: DiffSelection;
  flow?: boolean;
  wrap?: boolean;
}

export interface DiffViewHandle {
  scrollToHunk: (direction: 1 | -1) => void;
}

export const DiffUnifiedView = forwardRef<DiffViewHandle, Props>(
  function DiffUnifiedView({ lines, selection, flow = false, wrap = false }, ref) {
    const containerRef = useRef<HTMLDivElement>(null);
    const scrollToHunk = useCallback(
      (direction: 1 | -1) => {
        const container = containerRef.current;
        if (!container) return;
        const hunks = Array.from(
          container.querySelectorAll<HTMLElement>("[data-diff-hunk]"),
        );
        const target =
          direction === 1
            ? hunks.find((hunk) => hunk.offsetTop > container.scrollTop + 1)
            : [...hunks]
                .reverse()
                .find((hunk) => hunk.offsetTop < container.scrollTop - 1);
        if (target) container.scrollTo({ top: target.offsetTop, behavior: "smooth" });
      },
      [],
    );

    useImperativeHandle(ref, () => ({ scrollToHunk }), [scrollToHunk]);

    const rowHeight = flow ? "min-h-5.5" : "min-h-5";
    const gutterSize = flow ? "text-body-sm" : "text-label";

    return (
      <div
        ref={containerRef}
        // External: In scroll mode the positioned container makes hunk offsetTop relative to the scroller.
        className={
          flow
            ? "code-surface select-text"
            : "code-surface select-text relative flex-1 overflow-auto"
        }
      >
        <div className="py-0.5">
          {lines.map((line, i) => {
            if (line.type === "hunk-header") {
              return (
                <div
                  key={i}
                  data-diff-hunk
                  className={cn(
                    "flex mt-1 first:mt-0",
                    wrap ? "whitespace-pre-wrap" : "whitespace-pre",
                    rowHeight,
                  )}
                >
                  <span className="w-18 shrink-0" />
                  <span
                    className={cn(
                      "text-subtle-foreground px-3",
                      gutterSize,
                      wrap && "min-w-0 break-words",
                    )}
                  >
                    {line.content}
                  </span>
                </div>
              );
            }

            const style = diffRowStyle(line);
            const side = sideOf(line);
            const lineNo = lineNumberOn(line, side);
            const selectable = !!selection && lineNo != null;
            const selected = selectable && selection.isSelected(line, side);
            const under = selection?.renderUnder?.(line, side);

            const numberClass = cn(
              "inline-block w-9 text-right pr-2 tabular-nums",
              gutterSize,
              selected ? SELECTED_NUMBER_CLASS : "text-muted-foreground",
            );

            return (
              <Fragment key={i}>
                <div
                  data-diff-row={selectable ? `${side}:${lineNo}` : undefined}
                  data-selected={selected ? "true" : undefined}
                  className={cn(
                    "flex",
                    wrap ? "whitespace-pre-wrap" : "whitespace-pre",
                    rowHeight,
                    selected ? SELECTED_ROW_CLASS : style.bgClass,
                  )}
                >
                  {/* External: Keep clicks on the gutter so dragging over code still selects text. */}
                  <span
                    data-diff-line={selectable ? `${side}:${lineNo}` : undefined}
                    className={cn(
                      "flex w-18 shrink-0 select-none",
                      selectable && "cursor-pointer hover:bg-sel",
                    )}
                    onMouseDown={
                      selectable
                        ? (e) => {
                            if (e.shiftKey) e.preventDefault();
                          }
                        : undefined
                    }
                    onClick={
                      selectable
                        ? (e) => selection.onSelect(line, side, e.shiftKey)
                        : undefined
                    }
                  >
                    <span className={numberClass}>{line.oldLine ?? ""}</span>
                    <span className={numberClass}>{line.newLine ?? ""}</span>
                  </span>
                  <span
                    className={`inline-block w-4 shrink-0 text-center select-none ${style.prefixColor}`}
                  >
                    {style.prefixChar}
                  </span>
                  <span className={cn("flex-1 min-w-0 pr-4", wrap && "break-words")}>
                    {style.isOursMarker && (
                      <span className="text-micro font-semibold text-needs-you mr-2">OURS</span>
                    )}
                    {style.isTheirsMarker && (
                      <span className="text-micro font-semibold text-accent-violet mr-2">
                        THEIRS
                      </span>
                    )}
                    {line.content}
                  </span>
                </div>
                {under}
              </Fragment>
            );
          })}
        </div>
      </div>
    );
  },
);
