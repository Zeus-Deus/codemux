import type { WorkspaceCreateResult } from "@/tauri/commands";

export function initialTerminalTabId(created: WorkspaceCreateResult): string {
  if (!created.initialTabId) {
    throw new Error(`Workspace ${created.workspaceId} has no initial terminal tab`);
  }
  return created.initialTabId;
}
