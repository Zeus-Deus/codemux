import { useLayoutEffect, useState, type RefObject } from "react";

const MENU_MARGINS_PX = 16;

const MIN_ROOM_PX = 120;

const TITLE_BAR_SELECTOR = '[data-testid="floating-titlebar"]';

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
  const titleBar = document.querySelector(TITLE_BAR_SELECTOR);
  if (titleBar) clipTop = Math.max(clipTop, titleBar.getBoundingClientRect().bottom);
  return Math.max(MIN_ROOM_PX, Math.floor(rect.top - clipTop - MENU_MARGINS_PX));
}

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
    const viewport = window.visualViewport;
    window.addEventListener("resize", update);
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    const anchor = menu.offsetParent ?? menu.parentElement;
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    if (anchor) observer?.observe(anchor);
    return () => {
      window.removeEventListener("resize", update);
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, [ref, open]);
  return open ? room : undefined;
}
