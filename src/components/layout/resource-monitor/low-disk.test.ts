import { describe, expect, it } from "vitest";
import type { ResourceDiskMetrics } from "@/tauri/types";
import { createLowDiskNotifier } from "./utils/low-disk-notifier";
import { getDiskSeverity } from "./utils/resource-severity";

const GB = 1024 ** 3;
const TB = 1024 * GB;

function disk(available: number, total = 500 * GB, role: ResourceDiskMetrics["role"] = "app_data"): ResourceDiskMetrics {
  return { role, total_bytes: total, available_bytes: available };
}

describe("getDiskSeverity", () => {
  it("is high under 1 GB free regardless of volume size", () => {
    expect(getDiskSeverity(0.9 * GB, 4 * TB)).toBe("high");
    expect(getDiskSeverity(0, 64 * GB)).toBe("high");
  });

  it("warns under 5 GB on small and mid-size volumes", () => {
    expect(getDiskSeverity(4.9 * GB, 64 * GB)).toBe("elevated");
    expect(getDiskSeverity(5 * GB, 64 * GB)).toBe("normal");
  });

  it("scales the warning with 5% of the volume, up to 20 GB", () => {
    // 5% of 300 GB = 15 GB.
    expect(getDiskSeverity(14 * GB, 300 * GB)).toBe("elevated");
    expect(getDiskSeverity(16 * GB, 300 * GB)).toBe("normal");
    // 5% of 4 TB is ~205 GB; the 20 GB cap keeps that from warning.
    expect(getDiskSeverity(19 * GB, 4 * TB)).toBe("elevated");
    expect(getDiskSeverity(100 * GB, 4 * TB)).toBe("normal");
  });

  it("treats an unknown volume size as normal", () => {
    expect(getDiskSeverity(0, 0)).toBe("normal");
    expect(getDiskSeverity(Number.NaN, 100 * GB)).toBe("normal");
  });
});

describe("createLowDiskNotifier", () => {
  it("stays quiet while there is room", () => {
    const next = createLowDiskNotifier();
    expect(next([disk(200 * GB)])).toEqual([]);
  });

  it("announces crossing into the warning state once, not on every poll", () => {
    const next = createLowDiskNotifier();
    expect(next([disk(3 * GB)])).toEqual([
      { role: "app_data", severity: "elevated", availableBytes: 3 * GB },
    ]);
    expect(next([disk(3 * GB)])).toEqual([]);
    expect(next([disk(2.5 * GB)])).toEqual([]);
  });

  it("announces again when the disk gets critically full", () => {
    const next = createLowDiskNotifier();
    next([disk(3 * GB)]);
    expect(next([disk(0.5 * GB)])).toEqual([
      { role: "app_data", severity: "high", availableBytes: 0.5 * GB },
    ]);
    expect(next([disk(0.4 * GB)])).toEqual([]);
  });

  it("does not re-fire while free space hovers around a threshold", () => {
    const next = createLowDiskNotifier();
    expect(next([disk(4.9 * GB)])).toHaveLength(1);
    expect(next([disk(5.1 * GB)])).toEqual([]);
    expect(next([disk(4.9 * GB)])).toEqual([]);
  });

  it("tracks each volume separately", () => {
    const next = createLowDiskNotifier();
    expect(next([disk(3 * GB), disk(200 * GB, 500 * GB, "workspace")])).toHaveLength(1);
    expect(next([disk(3 * GB), disk(3 * GB, 500 * GB, "workspace")])).toEqual([
      { role: "workspace", severity: "elevated", availableBytes: 3 * GB },
    ]);
  });
});
