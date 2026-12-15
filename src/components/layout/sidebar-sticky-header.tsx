import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { ScrollEdgeFade } from "@/components/ui/scroll-edge-fade";

export function SidebarStickyHeader({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);

  useLayoutEffect(() => {
    const header = ref.current;
    const scroller = header?.closest<HTMLElement>('[data-sidebar="content"]');
    if (!header || !scroller) return;

    const publish = () =>
      scroller.style.setProperty("--sidebar-sticky-h", `${header.offsetHeight}px`);
    const sync = () => setScrolled(scroller.scrollTop > 0);
    publish();
    sync();
    scroller.style.scrollPaddingTop = "calc(var(--sidebar-sticky-h) + 8px)";
    scroller.style.scrollPaddingBottom = "calc(var(--sidebar-sticky-foot-h, 0px) + 8px)";

    const resizeObserver =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(publish);
    resizeObserver?.observe(header);
    scroller.addEventListener("scroll", sync, { passive: true });
    return () => {
      resizeObserver?.disconnect();
      scroller.removeEventListener("scroll", sync);
      scroller.style.removeProperty("--sidebar-sticky-h");
      scroller.style.scrollPaddingTop = "";
      scroller.style.scrollPaddingBottom = "";
    };
  }, []);

  return (
    <div ref={ref} data-sidebar-sticky-header className="sticky top-0 z-10 bg-sidebar">
      {children}
      <ScrollEdgeFade
        edge="top"
        visible={scrolled}
        surface="var(--sidebar)"
        className="top-full h-3"
      />
    </div>
  );
}
