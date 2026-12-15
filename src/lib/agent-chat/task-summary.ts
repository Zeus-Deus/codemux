import type { TasksSnapshot } from "@/tauri/events";

export interface TaskChipSummary {
  completed: number;
  total: number;
  running: boolean;
  current: string;
}

export function taskChipSummary(
  tasks: TasksSnapshot | null | undefined,
  streaming: boolean,
): TaskChipSummary | null {
  if (!tasks || tasks.tasks.length === 0) return null;
  const list = tasks.tasks;
  const current =
    list.find((task) => task.status === "in_progress") ??
    list.find((task) => task.status === "pending") ??
    list[list.length - 1];
  return {
    completed: list.filter((task) => task.status === "completed").length,
    total: list.length,
    running: streaming && list.some((task) => task.status === "in_progress"),
    current: current.title,
  };
}
