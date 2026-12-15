import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  computeSnoozePresets,
  formatTimeUntil,
  formatWakeLabel,
} from "./sidebar-snooze";

const HOUR = 3_600_000;
const NAIVE_DAY = 86_400_000;

const ORIGINAL_TZ = process.env.TZ;

function pinTimeZone(tz: string): void {
  beforeEach(() => {
    process.env.TZ = tz;
  });
}

afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

function local(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute = 0,
): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

function byId(now: number) {
  return new Map(computeSnoozePresets(now).map((p) => [p.id, p]));
}

describe("computeSnoozePresets", () => {
  pinTimeZone("America/New_York");

  it("offers all four presets at a normal midday moment", () => {
    const now = local(2026, 6, 10, 12);
    const presets = computeSnoozePresets(now);

    expect(presets.map((p) => p.id)).toEqual([
      "one-hour",
      "this-evening",
      "tomorrow",
      "next-week",
    ]);
    expect(presets.map((p) => p.label)).toEqual([
      "In 1 hour",
      "This evening",
      "Tomorrow",
      "Next week",
    ]);

    const at = byId(now);
    expect(at.get("one-hour")?.at).toBe(now + HOUR);
    expect(at.get("this-evening")?.at).toBe(local(2026, 6, 10, 18));
    expect(at.get("tomorrow")?.at).toBe(local(2026, 6, 11, 9));
    expect(at.get("next-week")?.at).toBe(local(2026, 6, 15, 9));
  });

  it("keeps 'in 1 hour' available at every hour of the day", () => {
    for (const hour of [0, 6, 12, 17, 23]) {
      const now = local(2026, 6, 10, hour);
      expect(byId(now).has("one-hour")).toBe(true);
    }
  });

  it.each([
    [17, 30],
    [23, 0],
  ])("suppresses 'this evening' at %i:%i", (hour, minute) => {
    const now = local(2026, 6, 10, hour, minute);
    const presets = computeSnoozePresets(now);
    expect(presets.map((p) => p.id)).toEqual([
      "one-hour",
      "tomorrow",
      "next-week",
    ]);
    expect(presets.every((p) => p.at > now)).toBe(true);
  });

  it("still offers 'this evening' at exactly one hour out", () => {
    const now = local(2026, 6, 10, 17);
    expect(byId(now).get("this-evening")?.at).toBe(local(2026, 6, 10, 18));
  });

  it.each([
    ["Monday", 8],
    ["Saturday", 13],
  ])("puts 'next week' on the coming Monday when today is %s", (_day, date) => {
    const now = local(2026, 6, date, 10);
    const nextWeek = byId(now).get("next-week");
    expect(nextWeek?.at).toBe(local(2026, 6, 15, 9));
    expect(new Date(nextWeek!.at).getDay()).toBe(1);
  });

  it("drops 'next week' on a Sunday, when the coming Monday IS tomorrow", () => {
    const now = local(2026, 6, 14, 10);
    const presets = computeSnoozePresets(now);
    expect(presets.map((p) => p.id)).toEqual([
      "one-hour",
      "this-evening",
      "tomorrow",
    ]);
    expect(byId(now).get("tomorrow")?.at).toBe(local(2026, 6, 15, 9));
  });

  it("keeps 'next week' distinct from 'tomorrow' on every other weekday", () => {
    for (let day = 8; day <= 13; day++) {
      const now = local(2026, 6, day, 10);
      const at = byId(now);
      const tomorrow = at.get("tomorrow");
      const nextWeek = at.get("next-week");
      expect(tomorrow).toBeDefined();
      expect(nextWeek).toBeDefined();
      expect(nextWeek!.at - tomorrow!.at).toBeGreaterThanOrEqual(NAIVE_DAY - HOUR);
    }
  });
});

const NINE_AM = /\b0?9[:.]00/;
const SIX_PM = /\b(0?6|18)[:.]00/;

describe("formatWakeLabel", () => {
  pinTimeZone("America/New_York");

  it("gives a wake later today the bare time — the date would be noise", () => {
    const now = local(2026, 6, 10, 12);
    const label = formatWakeLabel(now, local(2026, 6, 10, 18));
    expect(label).toMatch(SIX_PM);
    expect(label).not.toMatch(/Tomorrow|Wed|Thu/);
  });

  it("names tomorrow as tomorrow", () => {
    const now = local(2026, 6, 10, 12);
    const label = formatWakeLabel(now, local(2026, 6, 11, 9));
    expect(label).toMatch(/^Tomorrow /);
    expect(label).toMatch(NINE_AM);
  });

  it("names anything further out by weekday, which is what people plan on", () => {
    const now = local(2026, 6, 10, 12);
    const label = formatWakeLabel(now, local(2026, 6, 15, 9));
    expect(label).toMatch(/^Mon /);
    expect(label).toMatch(NINE_AM);
  });

  it("reads 'Tomorrow' for an hour-from-now that crosses midnight", () => {
    const now = local(2026, 6, 10, 23, 30);
    expect(formatWakeLabel(now, now + HOUR)).toMatch(/^Tomorrow /);
  });

  it.each([
    ["23-hour day (spring forward)", [2026, 3, 7], [2026, 3, 8]],
    ["25-hour day (fall back)", [2026, 10, 31], [2026, 11, 1]],
  ] as const)("still calls a %s tomorrow", (_name, [y, m, d], [y2, m2, d2]) => {
    const now = local(y, m, d, 12);
    expect(formatWakeLabel(now, local(y2, m2, d2, 9))).toMatch(/^Tomorrow /);
  });
});

describe("computeSnoozePresets — whenLabel", () => {
  pinTimeZone("America/New_York");

  it("labels every preset with the instant it actually fires", () => {
    const now = local(2026, 6, 10, 12);
    const at = byId(now);
    expect(at.get("one-hour")?.whenLabel).toMatch(/\b0?1[:.]00/);
    expect(at.get("this-evening")?.whenLabel).toMatch(SIX_PM);
    expect(at.get("tomorrow")?.whenLabel).not.toMatch(/Tomorrow/);
    expect(at.get("tomorrow")?.whenLabel).toMatch(NINE_AM);
    expect(at.get("next-week")?.whenLabel).toMatch(/^Mon /);
  });

  it.each([
    ["a normal day", [2026, 6, 10]],
    ["a spring-forward", [2026, 3, 7]],
    ["a fall-back", [2026, 10, 31]],
  ] as const)("keeps the label and the wake time the same instant on %s", (_name, [y, m, d]) => {
    const now = local(y, m, d, 12);
    for (const preset of computeSnoozePresets(now)) {
      const full = formatWakeLabel(now, preset.at);
      const expected =
        preset.id === "tomorrow" ? full.replace(/^Tomorrow\s+/, "") : full;
      expect(preset.whenLabel).toBe(expected);
      expect(full).toContain(preset.whenLabel);
    }
  });

  it("still names the day when the relative label does not", () => {
    const at = byId(local(2026, 6, 10, 23, 30));
    expect(at.get("one-hour")?.whenLabel).toMatch(/^Tomorrow /);
  });
});

describe("computeSnoozePresets across DST boundaries", () => {
  pinTimeZone("America/New_York");

  it("lands at 09:00 local across a spring-forward (23-hour day)", () => {
    const now = local(2026, 3, 7, 12);

    const at = byId(now);
    const tomorrow = new Date(at.get("tomorrow")!.at);
    expect(tomorrow.getDate()).toBe(8);
    expect(tomorrow.getHours()).toBe(9);
    expect(tomorrow.getMinutes()).toBe(0);
    expect(at.get("tomorrow")!.at - now).toBe(20 * HOUR);

    const nextWeek = new Date(at.get("next-week")!.at);
    expect(nextWeek.getDate()).toBe(9);
    expect(nextWeek.getHours()).toBe(9);
    expect(at.get("next-week")!.at - now).toBe(44 * HOUR);

    expect(new Date(now + NAIVE_DAY).getHours()).toBe(13);
  });

  it("lands at 09:00 local across a fall-back (25-hour day)", () => {
    const now = local(2026, 10, 31, 12);

    const at = byId(now);
    const tomorrow = new Date(at.get("tomorrow")!.at);
    expect(tomorrow.getMonth()).toBe(10);
    expect(tomorrow.getDate()).toBe(1);
    expect(tomorrow.getHours()).toBe(9);
    expect(at.get("tomorrow")!.at - now).toBe(22 * HOUR);

    const nextWeek = new Date(at.get("next-week")!.at);
    expect(nextWeek.getDate()).toBe(2);
    expect(nextWeek.getHours()).toBe(9);
    expect(at.get("next-week")!.at - now).toBe(46 * HOUR);

    expect(new Date(now + NAIVE_DAY).getHours()).toBe(11);
  });
});

describe("computeSnoozePresets in a non-US timezone", () => {
  pinTimeZone("Europe/Berlin");

  it("lands at 09:00 local across Berlin's spring-forward", () => {
    const now = local(2026, 3, 28, 12);
    const tomorrow = byId(now).get("tomorrow")!;
    expect(new Date(tomorrow.at).getDate()).toBe(29);
    expect(new Date(tomorrow.at).getHours()).toBe(9);
    expect(tomorrow.at - now).toBe(20 * HOUR);
  });
});

describe("formatTimeUntil", () => {
  it.each([
    [0, "now"],
    [-1, "now"],
    [-3 * HOUR, "now"],
    [1_000, "1s"],
    [59_999, "59s"],
    [60_000, "1m"],
    [90_000, "1m"],
    [59 * 60_000, "59m"],
    [HOUR, "1h"],
    [HOUR + 12 * 60_000, "1h12m"],
    [23 * HOUR + 59 * 60_000, "23h59m"],
    [24 * HOUR, "1d"],
    [27 * HOUR, "1d3h"],
    [7 * NAIVE_DAY, "7d"],
  ])("formats %i ms as %s", (ms, expected) => {
    expect(formatTimeUntil(ms)).toBe(expected);
  });

  it("never renders a preset's countdown as a negative duration", () => {
    const now = Date.parse("2026-06-10T12:00:00Z");
    for (const preset of computeSnoozePresets(now)) {
      expect(formatTimeUntil(preset.at - now)).not.toMatch(/^-/);
    }
  });
});
