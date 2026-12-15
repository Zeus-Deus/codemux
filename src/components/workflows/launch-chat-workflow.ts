import { randomUUID } from "@/lib/uuid";
import { modelLabel, modelsForProvider } from "@/lib/agent-chat/capability-defaults";
import { buildChatWorkflowLaunch } from "@/lib/workflows/chat-workflow";
import { buildWorkflowRoutes, getWorkflowSettings } from "@/lib/workflows/workflow-settings";
import { useWorkflowUIStore } from "@/stores/workflow-ui-store";
import type { AgentChatProviderKind } from "@/tauri/types";
import { workflowCapabilities, workflowScriptRun, type WorkflowRunSnapshot } from "@/tauri/workflows";

const MAX_GOAL_BYTES = 65_536;

export function workflowGoalWithContext(goal: string, context: string | null | undefined): string {
  const full = context?.trim() ? `${goal}\n\n${context}` : goal;
  if (new TextEncoder().encode(full).length > MAX_GOAL_BYTES) {
    throw new Error("The attached context is too large for a workflow (64 KB). Remove an attachment and try again.");
  }
  return full;
}

export async function launchChatWorkflow({
  workspaceId,
  threadId,
  goal,
  context,
  provider,
  model,
  anchorEventId,
}: {
  workspaceId: string;
  threadId: string;
  goal: string;
  context?: string | null;
  provider: AgentChatProviderKind;
  model: string | null;
  anchorEventId: number | null;
}): Promise<WorkflowRunSnapshot> {
  const capabilities = await workflowCapabilities();
  const settings = getWorkflowSettings();
  const plan = buildWorkflowRoutes({
    settings,
    capabilities,
    chat: { provider, model },
    models: (kind) => modelsForProvider(kind),
    modelLabel: (kind, id) => modelLabel(kind, id),
  });
  if (plan.problem) throw new Error(plan.problem);
  const launch = buildChatWorkflowLaunch({ workspaceId, goal: workflowGoalWithContext(goal, context), title: goal, settings, plan });
  const run = await workflowScriptRun(launch.spec, launch.source, launch.args, randomUUID());
  const store = useWorkflowUIStore.getState();
  store.linkChatRun(threadId, { runId: run.id, workspaceId, anchorEventId, createdAt: Date.now() });
  store.selectRun(workspaceId, run.id);
  return run;
}
