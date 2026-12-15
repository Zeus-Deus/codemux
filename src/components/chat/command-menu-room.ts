import { useLayoutEffect, useState, type RefObject } from "react";

/** Space kept free between a composer menu and its anchor (the menus'
 *  `mb-2`) plus the same again above it, so it never touches the edge. */
const MENU_MARGINS_PX = 16;

/** Desktop keeps a few rows visible even in a short pane. A touch
 * viewport has to keep the very first result reachable. */
const MIN_ROOM_PX = 120;

const TITLE_BAR_SELECTOR = '[data-testid="floating-titlebar"]';

/**
 * Height available to a menu that rises from `bottom-full` of its anchor
 * (the composer card) before a clipping ancestor — the chat's scroll area
 * under the header — the visible viewport or the floating title bar cuts it
 * off. `undefined` without layout (jsdom), so callers keep their CSS caps.
 */
export function roomAbove(menu: HTMLElement): number | undefined {
  const anchor = menu.offsetParent ?? menu.parentElement;
  if (!anchor) return undefined;
  const rect = anchor.getBoundingClientRect();
  if (rect.height === 0) return undefined;
  let clipTop = Math.max(0, window.visualViewport?.offsetTop ?? 0);
  for (let el = anchor.parentElement; el; el = el.parentElement) {
    if (getComputedStyle(el).overflowY !== "visible") {
      clipTop = Math.max(clipTop, el.getBoundingClientRect().top);
    }
  }
  // The floating title bar overlays the window's top edge instead of
  // clipping it — a new chat's pane starts at 0 underneath it — so no
  // ancestor reports it. Stop the menu at its bottom.
  const titleBar = document.querySelector(TITLE_BAR_SELECTOR);
  if (titleBar) clipTop = Math.max(clipTop, titleBar.getBoundingClientRect().bottom);
  const floor = document.documentElement.hasAttribute("data-mobile") ? 44 : MIN_ROOM_PX;
  return Math.max(floor, Math.floor(rect.top - clipTop - MENU_MARGINS_PX));
}

/** {@link roomAbove}, kept current while the menu is open: the card grows
 *  as the draft wraps, and a phone keyboard resizes the visible viewport. */
export function useRoomAbove(
  ref: RefObject<HTMLElement | null>,
  open: boolean,
): number | undefined {
  const [room, setRoom] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!open || !menu) return;
    const update = () => setRoom(roomAbove(menu));
    update();
    // The mobile shell follows visualViewport in an animation frame.
    // A read inside the resize event still sees the previous anchor.
    let frame: number | null = null;
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => { frame = null; update(); });
    };
    const viewport = window.visualViewport;
    window.addEventListener("resize", schedule);
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    const anchor = menu.offsetParent ?? menu.parentElement;
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    if (anchor) {
      observer?.observe(anchor);
      const surface = anchor.closest("[data-chat-landing], [data-agent-chat-pane]");
      if (surface) observer?.observe(surface);
    }
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      observer?.disconnect();
    };
  }, [ref, open]);
  return open ? room : undefined;
}
