import type { ResourceDiskMetrics, ResourceDiskRole } from "@/tauri/types";
import type { UsageSeverity } from "../types";
import { getDiskSeverity } from "./resource-severity";

const RANK: Record<UsageSeverity, number> = { normal: 0, elevated: 1, high: 2 };

export interface LowDiskNotice {
  role: ResourceDiskRole;
  severity: Exclude<UsageSeverity, "normal">;
  availableBytes: number;
}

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
