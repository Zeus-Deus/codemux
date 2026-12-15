export type IdlePrefetchLoader = () => Promise<unknown>;

const IDLE_TIMEOUT_MS = 2_000;
const FALLBACK_DELAY_MS = 1_000;

export function scheduleSequentialIdlePrefetch(
  loaders: readonly IdlePrefetchLoader[],
): () => void {
  let cancelled = false;
  let idleHandle: number | null = null;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

  const run = async () => {
    for (const load of loaders) {
      if (cancelled) return;
      try {
        await load();
      } catch (error) {
        console.warn("[prefetch] lazy chunk failed:", error);
      }
    }
  };

  if (typeof requestIdleCallback === "function") {
    idleHandle = requestIdleCallback(() => {
      idleHandle = null;
      if (!cancelled) void run();
    }, { timeout: IDLE_TIMEOUT_MS });
  } else {
    timeoutHandle = setTimeout(() => {
      timeoutHandle = null;
      if (!cancelled) void run();
    }, FALLBACK_DELAY_MS);
  }

  return () => {
    cancelled = true;
    if (idleHandle !== null && typeof cancelIdleCallback === "function") {
      cancelIdleCallback(idleHandle);
      idleHandle = null;
    }
    if (timeoutHandle !== null) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
  };
}
