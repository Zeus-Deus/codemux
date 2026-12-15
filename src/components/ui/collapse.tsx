import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { cn } from "@/lib/utils";

const SETTLE_FALLBACK_MS = 250;

type Phase = "closed" | "opening" | "open" | "closing";

export function Collapse({
  open,
  id,
  keepMounted = false,
  className,
  children,
}: {
  open: boolean;
  id?: string;
  keepMounted?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const [mounted, setMounted] = useState(open);
  const [phase, setPhase] = useState<Phase>(open ? "open" : "closed");
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (open && !mounted) {
      setMounted(true);
      return;
    }
    if (open && (phase === "closed" || phase === "closing")) {
      void ref.current?.offsetHeight;
      setPhase("opening");
    } else if (!open && (phase === "open" || phase === "opening")) {
      setPhase("closing");
    }
  }, [mounted, open, phase]);

  const settle = () => {
    if (phase === "opening") setPhase("open");
    else if (phase === "closing") {
      setPhase("closed");
      if (!keepMounted) setMounted(false);
    }
  };
  const settleRef = useRef(settle);
  settleRef.current = settle;
  const moving = phase === "opening" || phase === "closing";
  useEffect(() => {
    if (!moving) return;
    const element = ref.current;
    const style = element ? getComputedStyle(element) : null;
    if (
      style &&
      (style.transitionProperty === "none" ||
        !(parseFloat(style.transitionDuration) >= 0.001))
    ) {
      settleRef.current();
      return;
    }
    const timer = window.setTimeout(() => settleRef.current(), SETTLE_FALLBACK_MS);
    return () => window.clearTimeout(timer);
  }, [moving, phase]);

  if (!mounted) return null;
  const expanded = phase === "opening" || phase === "open";
  return (
    <div
      ref={ref}
      id={id}
      data-slot="collapse"
      data-state={expanded ? "open" : "closed"}
      inert={!expanded}
      aria-hidden={!expanded || undefined}
      onTransitionEnd={(event) => {
        if (event.target === event.currentTarget) settle();
      }}
      className={cn(
        "grid transition-[grid-template-rows,opacity] duration-150 ease-drawer motion-reduce:transition-none",
        expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr] opacity-0 duration-100 ease-out",
      )}
    >
      <div
        className={cn(
          "min-h-0 min-w-0",
          phase === "open" ? "overflow-visible" : "overflow-hidden",
          className,
        )}
      >
        {children}
      </div>
    </div>
  );
}
