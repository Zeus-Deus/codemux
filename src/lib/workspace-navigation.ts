export interface WorkspaceNavigationItem {
  workspace_id: string;
}

export function selectWorkspaceNavigationTarget(
  workspaces: readonly WorkspaceNavigationItem[],
  currentWorkspaceId: string | null | undefined,
  step: number,
): string | null {
  if (workspaces.length === 0 || currentWorkspaceId == null) return null;

  const currentIndex = workspaces.findIndex(
    (workspace) => workspace.workspace_id === currentWorkspaceId,
  );
  if (currentIndex < 0) return null;

  const normalizedStep = Number.isFinite(step) ? Math.trunc(step) : 0;
  const nextIndex =
    ((currentIndex + normalizedStep) % workspaces.length + workspaces.length) %
    workspaces.length;
  return workspaces[nextIndex]?.workspace_id ?? null;
}
