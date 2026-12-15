import { useEffect, useRef, useState } from "react";

import { SPINNER_DELAY_MS } from "@/components/ui/spinner";

export const SPINNER_MIN_VISIBLE_MS = 400;

export function useDelayedPending(
  pending: boolean,
  { delay = SPINNER_DELAY_MS, minVisible = SPINNER_MIN_VISIBLE_MS } = {},
): boolean {
  const [shown, setShown] = useState(false);
  const shownAt = useRef(0);

  useEffect(() => {
    if (pending === shown) return;
    const wait = pending ? delay : Math.max(0, minVisible - (Date.now() - shownAt.current));
    const timer = setTimeout(() => {
      if (pending) shownAt.current = Date.now();
      setShown(pending);
    }, wait);
    return () => clearTimeout(timer);
  }, [pending, shown, delay, minVisible]);

  return shown;
}
