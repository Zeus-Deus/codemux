import { useCallback, useEffect, useRef } from "react";

const LINE_HEIGHT_PX = 16;
const PAGE_HEIGHT_PX = 800;

export function normalizeWheelDelta(delta: number, deltaMode: number): number {
  switch (deltaMode) {
    case 1 /* WheelEvent.DOM_DELTA_LINE */:
      return delta * LINE_HEIGHT_PX;
    case 2 /* WheelEvent.DOM_DELTA_PAGE */:
      return (
        delta *
        (typeof window !== "undefined" && window.innerHeight
          ? window.innerHeight
          : PAGE_HEIGHT_PX)
      );
    default:
      return delta;
  }
}

export function useHorizontalWheelScroll<T extends HTMLElement>(): (
  node: T | null,
) => void {
  const detachRef = useRef<(() => void) | null>(null);

  useEffect(() => () => detachRef.current?.(), []);

  return useCallback((node: T | null) => {
    detachRef.current?.();
    detachRef.current = null;
    if (!node) return;
    const previousOwnership = node.getAttribute("data-native-wheel");
    node.setAttribute("data-native-wheel", "");

    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return;
      if (node.scrollWidth <= node.clientWidth) return;

      const delta = normalizeWheelDelta(e.deltaY, e.deltaMode);
      if (delta === 0) return;

      const before = node.scrollLeft;
      const max = node.scrollWidth - node.clientWidth;
      node.scrollLeft = Math.max(0, Math.min(max, before + delta));
      if (node.scrollLeft !== before) e.preventDefault();
    };

    node.addEventListener("wheel", onWheel, { passive: false });
    detachRef.current = () => {
      node.removeEventListener("wheel", onWheel);
      if (previousOwnership === null) node.removeAttribute("data-native-wheel");
      else node.setAttribute("data-native-wheel", previousOwnership);
    };
  }, []);
}
