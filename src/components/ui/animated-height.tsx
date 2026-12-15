import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { cn } from "@/lib/utils";

const CLIP_FALLBACK_MS = 250;

export function AnimatedHeight({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<{ height: number | null; clipping: boolean }>({
    height: null,
    clipping: false,
  });

  useLayoutEffect(() => {
    const element = contentRef.current;
    if (!element) return;
    const measure = () => {
      const height = element.offsetHeight;
      setState((current) =>
        current.height === height
          ? current
          : { height, clipping: current.height !== null },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!state.clipping) return;
    const timer = window.setTimeout(
      () => setState((current) => ({ ...current, clipping: false })),
      CLIP_FALLBACK_MS,
    );
    return () => window.clearTimeout(timer);
  }, [state.height, state.clipping]);

  return (
    <div
      data-slot="animated-height"
      className={cn(
        "transition-[height] duration-150 ease-drawer motion-reduce:transition-none",
        className,
      )}
      style={
        state.height === null
          ? undefined
          : { height: state.height, overflow: state.clipping ? "clip" : undefined }
      }
      onTransitionEnd={(event) => {
        if (event.target !== event.currentTarget || event.propertyName !== "height") return;
        setState((current) => (current.clipping ? { ...current, clipping: false } : current));
      }}
    >
      <div ref={contentRef} className="flow-root">
        {children}
      </div>
    </div>
  );
}
