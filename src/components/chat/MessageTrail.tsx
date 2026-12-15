import type * as React from "react";
import type { LegendListRef } from "@legendapp/list/react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { cn } from "@/lib/utils";
import { normalizeWheelDelta } from "@/lib/wheel";
import { tryAnimatedWheelScroll } from "@/lib/wheel-scrolling";

import {
  buildTrailEntries,
  findTrailEntryAtOffset,
  sampleTrailIndices,
  type TrailEntry,
} from "./message-trail";
import type { TranscriptSlot } from "./transcript-slots";

const TRAIL_MIN_TURNS = 3;
const TRAIL_MAX_TICKS = 24;
const TICK_SLOT_PX = 24;
const RAIL_PAD_PX = 12;
const SCROLL_MARGIN_PX = 10;
const CARD_EST_H = 96;

export const MessageTrail = memo(function MessageTrail({
  slots,
  listRef,
  topInset = 0,
  onNavigate,
}: {
  slots: TranscriptSlot[];
  listRef: React.RefObject<LegendListRef | null>;
  topInset?: number;
  onNavigate?: () => void;
}) {
  const entries = useMemo(() => buildTrailEntries(slots), [slots]);

  if (entries.length < TRAIL_MIN_TURNS) return null;
  return (
    <TrailRail
      entries={entries}
      listRef={listRef}
      topInset={topInset}
      onNavigate={onNavigate}
    />
  );
});

const TrailRail = memo(function TrailRail({
  entries,
  listRef,
  topInset,
  onNavigate,
}: {
  entries: TrailEntry[];
  listRef: React.RefObject<LegendListRef | null>;
  topInset: number;
  onNavigate?: () => void;
}) {
  const railRef = useRef<HTMLElement | null>(null);
  const tickRefs = useRef(new Map<number, HTMLSpanElement>());
  const [railHeight, setRailHeight] = useState(0);
  const [hovered, setHovered] = useState<{
    entryIndex: number;
    centerY: number;
  } | null>(null);

  const maxTicks = useMemo(() => {
    const avail = railHeight - RAIL_PAD_PX * 2;
    if (avail <= 0) return TRAIL_MAX_TICKS;
    return Math.max(
      TRAIL_MIN_TURNS,
      Math.min(TRAIL_MAX_TICKS, Math.floor(avail / TICK_SLOT_PX)),
    );
  }, [railHeight]);

  const ticks = useMemo(
    () => sampleTrailIndices(entries.length, maxTicks),
    [entries.length, maxTicks],
  );

  useLayoutEffect(() => {
    const el = railRef.current;
    if (!el) return;
    const update = () => setRailHeight(el.clientHeight);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const viewport = listRef.current?.getScrollableNode();
    if (!viewport) return;

    let frame = 0;
    const sync = () => {
      frame = 0;
      const state = listRef.current?.getState();
      if (!state) return;

      const scrollTop = viewport.scrollTop;
      const scrollBottom = scrollTop + viewport.clientHeight;
      const activeEntryIndex = findTrailEntryAtOffset(
        entries,
        scrollTop + 1,
        state.positionAtIndex,
      );

      let currentTick = -1;
      let nearestDistance = Infinity;
      for (const entryIndex of ticks) {
        const distance = Math.abs(entryIndex - activeEntryIndex);
        if (activeEntryIndex >= 0 && distance < nearestDistance) {
          nearestDistance = distance;
          currentTick = entryIndex;
        }
      }

      for (const entryIndex of ticks) {
        const strip = tickRefs.current.get(entryIndex);
        if (!strip) continue;
        const entry = entries[entryIndex];
        const rowTop = state.positionAtIndex(entry.slotIndex);
        const rowHeight = state.sizeAtIndex(entry.slotIndex);
        const inView =
          Number.isFinite(rowTop) &&
          rowTop < scrollBottom &&
          rowTop + Math.max(1, Number.isFinite(rowHeight) ? rowHeight : 1) >
            scrollTop;
        const current = entryIndex === currentTick;
        const nextInView = String(inView);
        const nextCurrent = String(current);
        if (strip.dataset.inView !== nextInView) {
          strip.dataset.inView = nextInView;
        }
        if (strip.dataset.current !== nextCurrent) {
          strip.dataset.current = nextCurrent;
        }
        const button = strip.parentElement;
        if (current && button?.getAttribute("aria-current") !== "true") {
          button?.setAttribute("aria-current", "true");
        } else if (!current && button?.hasAttribute("aria-current")) {
          button.removeAttribute("aria-current");
        }
      }
    };
    const scheduleSync = () => {
      if (frame === 0) frame = requestAnimationFrame(sync);
    };

    scheduleSync();
    viewport.addEventListener("scroll", scheduleSync, { passive: true });
    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(scheduleSync);
    resizeObserver?.observe(viewport);
    return () => {
      viewport.removeEventListener("scroll", scheduleSync);
      resizeObserver?.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [entries, listRef, ticks]);

  const showPreview = useCallback(
    (entryIndex: number, target: HTMLElement) => {
      const rail = railRef.current;
      if (!rail) return;
      const railRect = rail.getBoundingClientRect();
      const r = target.getBoundingClientRect();
      const centerY = r.top - railRect.top + r.height / 2;
      setHovered({ entryIndex, centerY });
    },
    [],
  );

  const hidePreview = useCallback(() => {
    setHovered(null);
  }, []);

  const forwardWheel = useCallback(
    (e: React.WheelEvent) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.deltaX !== 0) return;
      const viewport = listRef.current?.getScrollableNode();
      if (!viewport) return;
      viewport.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: e.deltaY,
          deltaX: e.deltaX,
          deltaMode: e.deltaMode,
          bubbles: true,
          cancelable: true,
        }),
      );
      const delta = normalizeWheelDelta(e.deltaY, e.deltaMode);
      if (!tryAnimatedWheelScroll(viewport, delta, e.nativeEvent)) viewport.scrollTop += delta;
    },
    [listRef],
  );

  const jumpTo = useCallback(
    (slotIndex: number) => {
      onNavigate?.();
      void listRef.current?.scrollToIndex({
        index: slotIndex,
        animated: false,
        viewPosition: 0,
        viewOffset: SCROLL_MARGIN_PX + topInset,
      });
    },
    [listRef, topInset, onNavigate],
  );

  const [rovingPos, setRovingPos] = useState<number | null>(null);
  const tabStop =
    rovingPos != null && rovingPos < ticks.length ? rovingPos : ticks.length - 1;
  const onRailKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    const buttons = railRef.current?.querySelectorAll<HTMLButtonElement>(
      "button[data-trail-tick]",
    );
    if (!buttons?.length) return;
    const from = [...buttons].indexOf(e.target as HTMLButtonElement);
    if (from < 0) return;
    const last = buttons.length - 1;
    const to =
      e.key === "ArrowUp" ? Math.max(0, from - 1)
      : e.key === "ArrowDown" ? Math.min(last, from + 1)
      : e.key === "Home" ? 0
      : e.key === "End" ? last
      : null;
    if (to == null) return;
    e.preventDefault();
    setRovingPos(to);
    buttons[to].focus();
  };

  const hoveredEntry = hovered ? entries[hovered.entryIndex] : null;
  const hoveredTickPosition = hovered
    ? ticks.indexOf(hovered.entryIndex)
    : -1;

  return (
    <nav
      ref={railRef}
      aria-label="Conversation turns"
      data-wheel-forwarder=""
      onWheel={forwardWheel}
      onMouseLeave={hidePreview}
      onBlur={hidePreview}
      onKeyDown={onRailKeyDown}
      className="group/rail absolute inset-y-0 left-0 z-20 flex w-7 flex-col items-center justify-center @max-[53rem]/transcript:hidden"
    >
      {ticks.map((entryIndex, tickPosition) => {
        const entry = entries[entryIndex];
        const hoverDistance =
          hoveredTickPosition < 0
            ? null
            : Math.abs(tickPosition - hoveredTickPosition);
        return (
          <button
            key={entry.messageId}
            type="button"
            data-trail-tick=""
            tabIndex={tickPosition === tabStop ? 0 : -1}
            aria-label={`Jump to turn ${entry.turnIndex + 1}: ${firstWords(entry.userText)}`}
            onClick={() => jumpTo(entry.slotIndex)}
            onMouseEnter={(e) => showPreview(entryIndex, e.currentTarget)}
            onFocus={(e) => {
              setRovingPos(tickPosition);
              showPreview(entryIndex, e.currentTarget);
            }}
            className="group/tick flex h-6 w-full shrink-0 items-center justify-center"
          >
            <span
              ref={(node) => {
                if (node) tickRefs.current.set(entryIndex, node);
                else tickRefs.current.delete(entryIndex);
              }}
              data-current="false"
              data-in-view="false"
              className={cn(
                "h-0.5 rounded-full bg-muted-foreground/30 opacity-55 transition-[width,background-color,opacity] duration-150 group-hover/transcript-list:opacity-100 group-focus-within/rail:opacity-100 data-[current=true]:bg-foreground/70 data-[in-view=true]:bg-foreground/90 group-focus-visible/tick:w-6 group-focus-visible/tick:bg-foreground",
                hoverDistance === 0
                  ? "w-6 bg-muted-foreground/75"
                  : hoverDistance === 1
                    ? "w-4"
                    : hoverDistance === 2
                      ? "w-2.5"
                      : "w-2",
              )}
            />
          </button>
        );
      })}

      {hoveredEntry ? (
        <div
          aria-hidden
          style={{ top: clampCardTop(hovered!.centerY, railHeight) }}
          className="pointer-events-none absolute left-full top-0 ml-1.5 w-65 -translate-y-1/2 animate-in fade-in-0 rounded-lg bg-popover p-2.5 text-label shadow-float duration-150"
        >
          <p className="line-clamp-2 font-medium leading-snug text-foreground">
            {hoveredEntry.userText || "Empty turn"}
          </p>
          {hoveredEntry.replySnippet ? (
            <p className="mt-1 line-clamp-3 leading-snug text-muted-foreground">
              {hoveredEntry.replySnippet}
            </p>
          ) : (
            <p className="mt-1 italic leading-snug text-subtle-foreground">
              No reply yet
            </p>
          )}
        </div>
      ) : null}
    </nav>
  );
});

function firstWords(text: string, n = 6): string {
  const words = text.split(/\s+/).filter(Boolean).slice(0, n);
  return words.length ? words.join(" ") : "empty turn";
}

function clampCardTop(centerY: number, railHeight: number): number {
  const half = CARD_EST_H / 2;
  const min = half + 6;
  const max = railHeight - half - 6;
  if (max <= min) return centerY;
  return Math.min(Math.max(centerY, min), max);
}
