import { createWorktreeWorkspace } from "@/tauri/commands";
import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";

export interface CheckOutRequest {
  projectRoot: string;
  headBranch: string | null;
  prNumber: number;
  existingWorkspaceId?: string | null;
}

export async function checkOutPr(req: CheckOutRequest): Promise<void> {
  if (req.existingWorkspaceId) {
    await activateWorkspaceInteraction(req.existingWorkspaceId);
    return;
  }
  if (!req.headBranch) {
    throw new Error("This pull request has no head branch to check out.");
  }
  await createWorktreeWorkspace(
    req.projectRoot,
    req.headBranch,
    false,
    "single",
    null,
    null,
    null,
    req.prNumber,
  );
}
