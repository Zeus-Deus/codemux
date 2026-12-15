import { useEffect, useState } from "react";

export function useElapsedSeconds(startedAt: number | null): number | null {
  const [elapsedSec, setElapsedSec] = useState<number | null>(null);
  useEffect(() => {
    if (startedAt === null) {
      setElapsedSec(null);
      return;
    }
    const tick = () => {
      const ms = Date.now() - startedAt;
      setElapsedSec(ms < 2_000 ? null : Math.floor(ms / 1_000));
    };
    tick();
    const id = window.setInterval(tick, 1_000);
    return () => window.clearInterval(id);
  }, [startedAt]);
  return elapsedSec;
}
