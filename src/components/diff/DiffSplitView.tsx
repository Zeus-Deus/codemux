import {
  useRef,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useState,
  forwardRef,
  Fragment,
  type ReactNode,
} from "react";
import type { DiffLine } from "@/lib/diff-parser";
import { buildSplitPairs } from "@/lib/diff-parser";
import { cn } from "@/lib/utils";
import { Separator } from "@/components/ui/separator";
import type { DiffViewHandle } from "./DiffUnifiedView";
import {
  diffRowStyle,
  SELECTED_NUMBER_CLASS,
  SELECTED_ROW_CLASS,
  type DiffRowSide,
  type DiffSelection,
} from "./diff-row";

interface Props {
  lines: DiffLine[];
  selection?: DiffSelection;
  flow?: boolean;
}

export type { DiffViewHandle };

function SplitSideLine({
  line,
  side,
  selection,
  flow = false,
}: {
  line: DiffLine | null;
  side: "left" | "right";
  selection?: DiffSelection;
  flow?: boolean;
}) {
  const rowHeight = flow ? "min-h-5.5" : "min-h-5";
  const gutterSize = flow ? "text-body-sm" : "text-label";

  if (!line) {
    return (
      <div className={cn("flex whitespace-pre", rowHeight)}>
        <span className="w-10 shrink-0 select-none" />
        <span className="flex-1" />
      </div>
    );
  }

  if (line.type === "hunk-header") {
    return (
      <div
        data-diff-hunk
        className={cn("flex whitespace-pre mt-1 first:mt-0", rowHeight)}
      >
        <span className="w-10 shrink-0 select-none" />
        <span className={cn("text-subtle-foreground px-2 truncate", gutterSize)}>
          {line.content}
        </span>
      </div>
    );
  }

  const lineNum = side === "left" ? line.oldLine : line.newLine;
  const anchorSide: DiffRowSide = side === "left" ? "LEFT" : "RIGHT";
  const style = diffRowStyle(line);
  const selectable = !!selection && lineNum != null;
  const selected = selectable && selection.isSelected(line, anchorSide);

  return (
    <div
      data-diff-row={selectable ? `${anchorSide}:${lineNum}` : undefined}
      data-selected={selected ? "true" : undefined}
      className={cn(
        "flex whitespace-pre",
        rowHeight,
        selected ? SELECTED_ROW_CLASS : style.bgClass,
      )}
    >
      {/* External: Keep clicks on the gutter so dragging over code still selects text. */}
      <span
        data-diff-line={selectable ? `${anchorSide}:${lineNum}` : undefined}
        className={cn(
          "inline-block w-10 shrink-0 text-right pr-2 tabular-nums select-none",
          gutterSize,
          selected ? SELECTED_NUMBER_CLASS : "text-muted-foreground",
          selectable && "cursor-pointer hover:bg-sel",
        )}
        onMouseDown={selectable ? (e) => { if (e.shiftKey) e.preventDefault(); } : undefined}
        onClick={
          selectable ? (e) => selection.onSelect(line, anchorSide, e.shiftKey) : undefined
        }
      >
        {lineNum ?? ""}
      </span>
      <span
        className={`inline-block w-4 shrink-0 text-center select-none ${style.prefixColor}`}
      >
        {style.prefixChar}
      </span>
      <span className="flex-1 min-w-0 pr-4">
        {style.isOursMarker && (
          <span className="text-micro font-semibold text-needs-you mr-2">OURS</span>
        )}
        {style.isTheirsMarker && (
          <span className="text-micro font-semibold text-accent-violet mr-2">THEIRS</span>
        )}
        {line.content}
      </span>
    </div>
  );
}

function underFor(
  selection: DiffSelection | undefined,
  line: DiffLine | null,
  side: DiffRowSide,
): ReactNode {
  if (!line || line.type === "hunk-header") return null;
  return selection?.renderUnder?.(line, side) ?? null;
}

function UnderRow({
  id,
  content,
  matchHeight,
  onMeasure,
  onRelease,
}: {
  id: string;
  content: ReactNode;
  matchHeight: number;
  onMeasure: (id: string, height: number) => void;
  onRelease: (id: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) {
      onMeasure(id, 0);
      return;
    }
    const report = () => onMeasure(id, el.offsetHeight);
    report();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  }, [content, id, onMeasure]);

  useLayoutEffect(() => () => onRelease(id), [id, onRelease]);

  if (!content) {
    return matchHeight > 0 ? <div aria-hidden style={{ height: matchHeight }} /> : null;
  }
  return (
    <div style={matchHeight > 0 ? { minHeight: matchHeight } : undefined}>
      <div ref={ref}>{content}</div>
    </div>
  );
}

export const DiffSplitView = forwardRef<DiffViewHandle, Props>(
  function DiffSplitView({ lines, selection, flow = false }, ref) {
    const leftRef = useRef<HTMLDivElement>(null);
    const rightRef = useRef<HTMLDivElement>(null);
    const isSyncing = useRef(false);

    const pairs = buildSplitPairs(lines);

    const unders = pairs.map((pair) => ({
      left: underFor(selection, pair.left, "LEFT"),
      right: underFor(selection, pair.right, "RIGHT"),
    }));

    const [underHeights, setUnderHeights] = useState<Record<string, number>>({});
    const measureUnder = useCallback((id: string, height: number) => {
      setUnderHeights((prev) => (prev[id] === height ? prev : { ...prev, [id]: height }));
    }, []);
    const releaseUnder = useCallback((id: string) => {
      setUnderHeights((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }, []);

    const scrollToHunk = useCallback(
      (direction: 1 | -1) => {
        const container = leftRef.current;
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
        if (target) {
          const top = target.offsetTop;
          leftRef.current?.scrollTo({ top, behavior: "smooth" });
          rightRef.current?.scrollTo({ top, behavior: "smooth" });
        }
      },
      [],
    );

    useImperativeHandle(ref, () => ({ scrollToHunk }), [scrollToHunk]);

    const handleScroll =
      (source: "left" | "right") => (e: React.UIEvent<HTMLDivElement>) => {
        if (isSyncing.current) return;
        isSyncing.current = true;
        const target =
          source === "left" ? rightRef.current : leftRef.current;
        if (target) target.scrollTop = e.currentTarget.scrollTop;
        requestAnimationFrame(() => {
          isSyncing.current = false;
        });
      };

    // External: Position each scroller so hunk offsetTop uses the same origin as scrollTop.
    const columnClass = flow ? "" : "relative overflow-auto";

    return (
      <div
        className={cn(
          "code-surface select-text grid grid-cols-[1fr_1px_1fr]",
          flow ? "" : "flex-1 min-h-0 overflow-hidden",
        )}
      >
        <div
          ref={leftRef}
          className={columnClass}
          onScroll={flow ? undefined : handleScroll("left")}
        >
          <div className="py-0.5">
            {pairs.map((pair, i) => (
              <Fragment key={i}>
                <SplitSideLine
                  line={pair.left}
                  side="left"
                  selection={selection}
                  flow={flow}
                />
                {(unders[i].left || unders[i].right) && (
                  <UnderRow
                    id={`${i}:left`}
                    content={unders[i].left}
                    matchHeight={underHeights[`${i}:right`] ?? 0}
                    onMeasure={measureUnder}
                    onRelease={releaseUnder}
                  />
                )}
              </Fragment>
            ))}
          </div>
        </div>

        <Separator orientation="vertical" className="bg-line" />

        <div
          ref={rightRef}
          className={columnClass}
          onScroll={flow ? undefined : handleScroll("right")}
        >
          <div className="py-0.5">
            {pairs.map((pair, i) => (
              <Fragment key={i}>
                <SplitSideLine
                  line={pair.right}
                  side="right"
                  selection={selection}
                  flow={flow}
                />
                {(unders[i].right || unders[i].left) && (
                  <UnderRow
                    id={`${i}:right`}
                    content={unders[i].right}
                    matchHeight={underHeights[`${i}:left`] ?? 0}
                    onMeasure={measureUnder}
                    onRelease={releaseUnder}
                  />
                )}
              </Fragment>
            ))}
          </div>
        </div>
      </div>
    );
  },
);
