import { formatBytes } from "@/lib/format-bytes";

export function formatMemory(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  return formatBytes(bytes);
}

export function formatCpu(percent: number): string {
  if (!Number.isFinite(percent) || percent < 0) return "0.0%";
  return `${percent.toFixed(1)}%`;
}

export function formatPercent(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "0%";
  return `${value.toFixed(0)}%`;
}
