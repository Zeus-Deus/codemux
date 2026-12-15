import { useEffect, useLayoutEffect, useRef } from "react";

import { cn } from "@/lib/utils";

const DEFAULT_INTERVAL_MS = 1000;

export function TickingText({
  compute,
  active = true,
  intervalMs = DEFAULT_INTERVAL_MS,
  className,
  testId,
}: {
  compute: (now: number) => string;
  active?: boolean;
  intervalMs?: number;
  className?: string;
  testId?: string;
}) {
  const nodeRef = useRef<HTMLSpanElement | null>(null);
  const computeRef = useRef(compute);
  const paintRef = useRef<() => void>(() => undefined);

  useLayoutEffect(() => {
    computeRef.current = compute;
    paintRef.current = () => {
      const node = nodeRef.current;
      if (!node) return;
      const next = computeRef.current(Date.now());
      if (node.textContent !== next) node.textContent = next;
    };
    paintRef.current();
  });

  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => paintRef.current(), intervalMs);
    return () => window.clearInterval(id);
  }, [active, intervalMs]);

  return (
    <span
      ref={nodeRef}
      className={cn("tabular-nums", className)}
      data-testid={testId}
    />
  );
}
