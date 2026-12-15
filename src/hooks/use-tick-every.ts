import { useEffect, useState } from "react";

export function useTickEvery(intervalMs: number): void {
  const [, force] = useState(0);
  useEffect(() => {
    if (intervalMs <= 0) return;
    const id = window.setInterval(() => force((c) => c + 1), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
}
