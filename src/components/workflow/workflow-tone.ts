import { statusTone, type SubagentToneClasses } from "@/lib/agent-chat/subagents";
import type { WorkflowPhaseStatus } from "@/lib/agent-chat/workflows";
import type { SubagentViewStatus, WorkflowRunStatus } from "@/lib/agent-chat/types";

export type { SubagentToneClasses };

export function workflowRunTone(status: WorkflowRunStatus): SubagentToneClasses {
  switch (status) {
    case "pending_approval":
    case "running":
      return statusTone("running");
    case "completed":
      return statusTone("completed");
    case "failed":
      return statusTone("failed");
    case "stopped":
      return statusTone("stopped");
  }
}

export function workflowPhaseTone(status: WorkflowPhaseStatus): SubagentToneClasses {
  switch (status) {
    case "pending":
    case "stopped":
    case "skipped":
      return statusTone("stopped");
    case "running":
      return statusTone("running");
    case "done":
      return statusTone("completed");
    case "failed":
      return statusTone("failed");
  }
}

export function workflowAgentTone(status: SubagentViewStatus): SubagentToneClasses {
  if (status === "pending") return statusTone("stopped");
  return statusTone(status);
}

export function workflowAgentOutcome(
  status: SubagentViewStatus,
): "completed" | "failed" | "halted" {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  return "halted";
}

export function findingTone(tone: "green" | "red" | "muted"): SubagentToneClasses {
  switch (tone) {
    case "green":
      return statusTone("completed");
    case "red":
      return statusTone("failed");
    case "muted":
      return statusTone("stopped");
  }
}
