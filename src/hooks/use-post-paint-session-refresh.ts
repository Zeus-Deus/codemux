import { useEffect } from "react";

import type { AuthSessionStatus } from "@/tauri/types";

export const PENDING_VERIFICATION_RETRY_DELAYS_MS: readonly number[] = [
  2_000, 5_000, 15_000, 30_000,
];

export function usePostPaintPendingSessionRefresh(
  isLoading: boolean,
  sessionStatus: AuthSessionStatus,
  onAfterPaint: () => void,
): void {
  useEffect(() => {
    if (isLoading || sessionStatus !== "pending-verification") return;

    let cancelled = false;
    let secondFrame: number | null = null;
    let retryTimer: number | null = null;
    let retryIndex = 0;

    const scheduleRetry = (): void => {
      if (retryIndex >= PENDING_VERIFICATION_RETRY_DELAYS_MS.length) return;
      const delay = PENDING_VERIFICATION_RETRY_DELAYS_MS[retryIndex];
      retryIndex += 1;
      retryTimer = window.setTimeout(() => {
        if (cancelled) return;
        onAfterPaint();
        scheduleRetry();
      }, delay);
    };
    const requestFrame = (callback: FrameRequestCallback): number => {
      if (typeof window.requestAnimationFrame === "function") {
        return window.requestAnimationFrame(callback);
      }
      return window.setTimeout(() => callback(performance.now()), 16);
    };
    const cancelFrame = (handle: number): void => {
      if (typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(handle);
      } else {
        window.clearTimeout(handle);
      }
    };

    const firstFrame = requestFrame(() => {
      secondFrame = requestFrame(() => {
        if (cancelled) return;
        onAfterPaint();
        scheduleRetry();
      });
    });

    return () => {
      cancelled = true;
      cancelFrame(firstFrame);
      if (secondFrame !== null) cancelFrame(secondFrame);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [isLoading, onAfterPaint, sessionStatus]);
}
