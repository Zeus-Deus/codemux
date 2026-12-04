// Decides when a low-disk toast is worth showing. The resource monitor polls
// every few seconds; the toast must not.

import type { ResourceDiskMetrics, ResourceDiskRole } from "@/tauri/types";
import type { UsageSeverity } from "../types";
import { getDiskSeverity } from "./resource-severity";

const RANK: Record<UsageSeverity, number> = { normal: 0, elevated: 1, high: 2 };

export interface LowDiskNotice {
  role: ResourceDiskRole;
  severity: Exclude<UsageSeverity, "normal">;
  availableBytes: number;
}

/**
 * Returns a function that maps each poll's disks to the notices to show.
 * A volume is announced once per severity level for the life of the
 * notifier: crossing into "elevated" warns, worsening to "high" warns again,
 * and nothing re-fires while free space hovers around a threshold. The
 * monitor's severity dot keeps showing the live state after that.
 */
export function createLowDiskNotifier() {
  const announced = new Map<ResourceDiskRole, UsageSeverity>();
  return (disks: readonly ResourceDiskMetrics[]): LowDiskNotice[] => {
    const notices: LowDiskNotice[] = [];
    for (const disk of disks) {
      const severity = getDiskSeverity(disk.available_bytes, disk.total_bytes);
      if (severity === "normal") continue;
      const previous = announced.get(disk.role) ?? "normal";
      if (RANK[severity] <= RANK[previous]) continue;
      announced.set(disk.role, severity);
      notices.push({ role: disk.role, severity, availableBytes: disk.available_bytes });
    }
    return notices;
  };
}
