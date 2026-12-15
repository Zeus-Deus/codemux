import { useLayoutEffect, useState } from "react";

const FALLBACK_WIDTH_PX = 256;

/** The layout box whose width always equals the sidebar's live, effective
 *  width: full width when expanded, `--sidebar-width-icon` in the collapsed
 *  icon rail, and the live drag value while `SidebarRail` is being dragged.
 *  See `Sidebar()` in `src/components/ui/sidebar.tsx`. On mobile, `Sidebar`
 *  swaps to a Radix `Sheet` instead and this node doesn't exist at all. */
const SIDEBAR_GAP_SELECTOR = '[data-slot="sidebar-gap"]';

export function useSidebarGapWidth(): number {
  const [width, setWidth] = useState(FALLBACK_WIDTH_PX);

  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined" || typeof MutationObserver === "undefined") {
      return;
    }

    let resizeObserver: ResizeObserver | null = null;
    let observedEl: HTMLElement | null = null;

    const detach = () => {
      resizeObserver?.disconnect();
      resizeObserver = null;
      observedEl = null;
    };

    const sync = () => {
      const el = document.querySelector<HTMLElement>(SIDEBAR_GAP_SELECTOR);
      if (el === observedEl) return;
      detach();
      if (!el) {
        setWidth(FALLBACK_WIDTH_PX);
        return;
      }
      observedEl = el;
      setWidth(el.getBoundingClientRect().width);
      resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (entry) setWidth(entry.contentRect.width);
      });
      resizeObserver.observe(el);
    };

    sync();

    const mutationObserver = new MutationObserver(sync);
    mutationObserver.observe(document.body, { childList: true, subtree: true });

    return () => {
      mutationObserver.disconnect();
      detach();
    };
  }, []);

  return width;
}
