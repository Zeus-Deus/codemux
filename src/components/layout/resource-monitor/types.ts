export type UsageSeverity = "normal" | "elevated" | "high";

export type SortOption = "memory" | "cpu" | "name";

export interface UsageValues {
  cpu: number;
  memory: number;
}
