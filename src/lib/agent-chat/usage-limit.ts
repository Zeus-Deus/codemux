import { formatClockTime } from "./goal";
import type { UsageLimitState } from "./types";
import type { UsageResumeBlockedReason } from "@/tauri/events";

export const AUTO_RESUME_PREFIX =
  "[Resumed automatically after a provider usage limit reset";

export const RESUME_GRACE_MS = 2 * 60_000;

export const FINE_TICK_WINDOW_MS = 2 * 60_000;

export const FINE_TICK_MS = 1_000;
export const COARSE_TICK_MS = 15_000;

const BLOCKED_REASON_TEXT: Record<UsageResumeBlockedReason, string> = {
  disabled: "Automatic resume was turned off in Settings → Agents.",
  unknown_reset: "No reset time was reported.",
  reset_passed: "The reported reset time had already passed.",
  reset_too_far: "The reset was more than 26 hours away.",
  attempts_exhausted: "Two automatic resumes were already used.",
  cancelled: "Automatic resume was cancelled.",
  dispatch_failed: "The resume couldn’t start.",
  storage_failed: "The automatic resume couldn’t be saved.",
};

const MANUAL_ONLY = "The agent won’t continue on its own.";

export function usageResumeExplanation(limit: UsageLimitState, now: number): string | null {
  if (limit.autoResumeAtMs !== null) {
    return usageLimitPhase(limit, now).kind === "reset"
      ? "Automatic resume hasn’t started."
      : null;
  }
  const reason =
    limit.autoResumeBlockedReason ??
    (limit.resetsAtMs === null ? "unknown_reset" : null);
  return reason ? `${BLOCKED_REASON_TEXT[reason]} ${MANUAL_ONLY}` : null;
}

const WINDOW_LABELS: Record<string, string> = {
  five_hour: "5-hour limit",
  seven_day: "weekly limit",
  seven_day_opus: "weekly Opus limit",
  seven_day_sonnet: "weekly Sonnet limit",
  overage: "overage limit",
};

export function usageWindowLabel(window: string | null | undefined): string | null {
  if (!window) return null;
  return WINDOW_LABELS[window] ?? null;
}

export function isAutoResumeText(text: string): boolean {
  return text.startsWith(AUTO_RESUME_PREFIX);
}

export function formatResetTime(ms: number, now: number = Date.now()): string {
  const time = formatClockTime(ms);
  const at = new Date(ms);
  const today = new Date(now);
  if (at.toDateString() === today.toDateString()) return time;
  const days = (startOfDay(at) - startOfDay(today)) / 86_400_000;
  if (days > 0 && days < 7) {
    return `${at.toLocaleDateString([], { weekday: "short" })} ${time}`;
  }
  return `${at.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function formatCountdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 120) return `1m ${String(seconds - 60).padStart(2, "0")}s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest ? `${hours}h ${rest}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest ? `${days}d ${rest}h` : `${days}d`;
}

export function usageLimitRecordText(
  resetsAtMs: number | null,
  window: string | null,
  now: number = Date.now(),
): string {
  const parts = ["Usage limit reached"];
  const label = usageWindowLabel(window);
  if (label) parts.push(label);
  if (resetsAtMs !== null) parts.push(`resets ${formatResetTime(resetsAtMs, now)}`);
  return parts.join(" · ");
}

export type UsageLimitPhase =
  | { kind: "armed"; at: number }
  | { kind: "resuming" }
  | { kind: "waiting"; at: number }
  | { kind: "reset" }
  | { kind: "reached" };

export function usageLimitPhase(
  limit: UsageLimitState,
  now: number,
): UsageLimitPhase {
  const { autoResumeAtMs, resetsAtMs } = limit;
  if (autoResumeAtMs !== null) {
    if (now < autoResumeAtMs) return { kind: "armed", at: autoResumeAtMs };
    if (now < autoResumeAtMs + RESUME_GRACE_MS) return { kind: "resuming" };
    return { kind: "reset" };
  }
  if (resetsAtMs === null) return { kind: "reached" };
  return now < resetsAtMs ? { kind: "waiting", at: resetsAtMs } : { kind: "reset" };
}

export function nextUsageLimitBoundary(
  limit: UsageLimitState,
  now: number,
): number | null {
  const candidates: number[] = [];
  const { autoResumeAtMs, resetsAtMs } = limit;
  if (autoResumeAtMs !== null) {
    candidates.push(
      autoResumeAtMs - FINE_TICK_WINDOW_MS,
      autoResumeAtMs,
      autoResumeAtMs + RESUME_GRACE_MS,
    );
  } else if (resetsAtMs !== null) {
    candidates.push(resetsAtMs - FINE_TICK_WINDOW_MS, resetsAtMs);
  }
  const future = candidates.filter((t) => t > now);
  return future.length > 0 ? Math.min(...future) : null;
}

export function countdownIntervalMs(at: number, now: number): number {
  return at - now <= FINE_TICK_WINDOW_MS ? FINE_TICK_MS : COARSE_TICK_MS;
}
