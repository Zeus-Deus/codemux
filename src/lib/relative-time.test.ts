import { describe, it, expect } from "vitest";
import { relativeTime } from "./relative-time";

const NOW = new Date("2026-04-29T20:00:00Z");

function ago(seconds: number): Date {
  return new Date(NOW.getTime() - seconds * 1000);
}

describe("relativeTime", () => {
  it.each([
    [0, "just now"],
    [59, "just now"],
    // Pulled mtime ahead of the local clock: render gracefully instead of
    // "-1 minute ago".
    [-30, "just now"],
    [60, "1 minute ago"],
    [119, "1 minute ago"],
    [120, "2 minutes ago"],
    [180, "3 minutes ago"],
    [59 * 60, "59 minutes ago"],
    [3600, "1 hour ago"],
    [2 * 3600, "2 hours ago"],
    [23 * 3600, "23 hours ago"],
    [24 * 3600, "1 day ago"],
    [2 * 24 * 3600, "2 days ago"],
    [6 * 24 * 3600, "6 days ago"],
  ])("%i seconds ago → %j", (seconds, expected) => {
    expect(relativeTime(ago(seconds), NOW)).toBe(expected);
  });

  it("falls back to a locale date string for >= 7 days old", () => {
    const oldDate = new Date("2026-04-01T12:00:00Z");
    const result = relativeTime(oldDate, NOW);
    // We can't pin the exact format (locale-dependent) but the
    // result must be the absolute date, not a relative phrase.
    expect(result).not.toContain("ago");
    expect(result).toBe(oldDate.toLocaleDateString());
  });
});
