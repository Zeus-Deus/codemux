import { withTimeFormat } from "@/lib/time-format";
import type { TimeFormat } from "@/stores/settings-store";

const HOUR_MS = 3_600_000;

const DAY_MS = 86_400_000;

const EVENING_HOUR = 18;

const MORNING_HOUR = 9;

const MIN_PRESET_LEAD_MS = HOUR_MS;

export interface SnoozePreset {
  id: "one-hour" | "this-evening" | "tomorrow" | "next-week";
  label: string;
  at: number;
  whenLabel: string;
}

function atLocalTimeOnDay(now: number, dayOffset: number, hour: number): number {
  const d = new Date(now);
  return new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate() + dayOffset,
    hour,
    0,
    0,
    0,
  ).getTime();
}

function daysToNextMonday(now: number): number {
  const dayOfWeek = new Date(now).getDay();
  return (8 - dayOfWeek) % 7 || 7;
}

function localDaysBetween(now: number, at: number): number {
  const startOfLocalDay = (ms: number) => {
    const d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  return Math.round((startOfLocalDay(at) - startOfLocalDay(now)) / DAY_MS);
}

export function formatWakeLabel(
  now: number,
  at: number,
  timeFormat: TimeFormat = "system",
): string {
  const when = new Date(at);
  const time = when.toLocaleTimeString(
    undefined,
    withTimeFormat({ hour: "numeric", minute: "2-digit" }, timeFormat),
  );
  const days = localDaysBetween(now, at);
  if (days <= 0) return time;
  if (days === 1) return `Tomorrow ${time}`;
  return `${when.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
}

export function computeSnoozePresets(
  now: number,
  timeFormat: TimeFormat = "system",
): SnoozePreset[] {
  const at = (
    id: SnoozePreset["id"],
    label: string,
    when: number,
  ): SnoozePreset => {
    const whenLabel = formatWakeLabel(now, when, timeFormat);
    return {
      id,
      label,
      at: when,
      whenLabel:
        id === "tomorrow" ? whenLabel.replace(/^Tomorrow\s+/, "") : whenLabel,
    };
  };

  const presets: SnoozePreset[] = [
    at("one-hour", "In 1 hour", now + HOUR_MS),
  ];

  const evening = atLocalTimeOnDay(now, 0, EVENING_HOUR);
  if (evening - now >= MIN_PRESET_LEAD_MS) {
    presets.push(at("this-evening", "This evening", evening));
  }

  const tomorrow = atLocalTimeOnDay(now, 1, MORNING_HOUR);
  presets.push(at("tomorrow", "Tomorrow", tomorrow));

  const nextWeek = atLocalTimeOnDay(now, daysToNextMonday(now), MORNING_HOUR);
  if (localDaysBetween(tomorrow, nextWeek) >= 1) {
    presets.push(at("next-week", "Next week", nextWeek));
  }

  return presets;
}

export function formatTimeUntil(ms: number): string {
  if (ms <= 0) return "now";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const totalHours = Math.floor(totalMin / 60);
  if (totalHours < 24) {
    const mins = totalMin % 60;
    return mins > 0 ? `${totalHours}h${mins}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d${hours}h` : `${days}d`;
}
