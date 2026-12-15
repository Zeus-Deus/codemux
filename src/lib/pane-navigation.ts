import type { PaneNodeSnapshot } from "@/tauri/types";

export type PaneDirection = "left" | "right" | "up" | "down";

export interface PaneRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function leafPaneIds(node: PaneNodeSnapshot): string[] {
  return node.kind === "split" ? node.children.flatMap(leafPaneIds) : [node.pane_id];
}

export function containsPane(node: PaneNodeSnapshot, paneId: string): boolean {
  if (node.pane_id === paneId) return true;
  return node.kind === "split" && node.children.some((c) => containsPane(c, paneId));
}

export function findPane(node: PaneNodeSnapshot, paneId: string): PaneNodeSnapshot | null {
  if (node.pane_id === paneId) return node;
  if (node.kind !== "split") return null;
  for (const child of node.children) {
    const match = findPane(child, paneId);
    if (match) return match;
  }
  return null;
}

const EDGE_SLACK_PX = 4;

function overlap(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

export function findPaneInDirection(
  active: PaneRect,
  candidates: ReadonlyArray<{ id: string; rect: PaneRect }>,
  direction: PaneDirection,
): string | null {
  const horizontal = direction === "left" || direction === "right";
  const activeCenter = horizontal
    ? (active.top + active.bottom) / 2
    : (active.left + active.right) / 2;

  let best: { id: string; rank: number[] } | null = null;
  for (const { id, rect } of candidates) {
    let gap: number;
    if (direction === "left") gap = active.left - rect.right;
    else if (direction === "right") gap = rect.left - active.right;
    else if (direction === "up") gap = active.top - rect.bottom;
    else gap = rect.top - active.bottom;
    if (gap < -EDGE_SLACK_PX) continue;

    const shared = horizontal
      ? overlap(active.top, active.bottom, rect.top, rect.bottom)
      : overlap(active.left, active.right, rect.left, rect.right);
    const center = horizontal ? (rect.top + rect.bottom) / 2 : (rect.left + rect.right) / 2;
    const drift = Math.abs(center - activeCenter);
    const roundedGap = Math.max(0, Math.round(gap / EDGE_SLACK_PX));
    const rank = [shared > 0 ? 0 : 1, roundedGap, -shared, drift];
    if (!best || isLower(rank, best.rank)) best = { id, rank };
  }
  return best?.id ?? null;
}

function isLower(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

export function measurePaneRects(ids: readonly string[]): Map<string, PaneRect> {
  const wanted = new Set(ids);
  const rects = new Map<string, PaneRect>();
  for (const el of document.querySelectorAll<HTMLElement>("[data-pane-drop-id]")) {
    const id = el.dataset.paneDropId;
    if (!id || !wanted.has(id)) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    rects.set(id, { left: r.left, top: r.top, right: r.right, bottom: r.bottom });
  }
  return rects;
}

export function focusPaneContent(paneId: string): void {
  let shell: HTMLElement | null = null;
  for (const el of document.querySelectorAll<HTMLElement>("[data-pane-drop-id]")) {
    if (el.dataset.paneDropId === paneId) shell = el;
  }
  if (!shell) return;
  const composer = shell.querySelector<HTMLElement>("[data-composer-input]");
  if (composer) {
    composer.focus({ preventScroll: true });
    return;
  }
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && !shell.contains(focused)) focused.blur();
}
