const locallyActivated = new Set<string>();

export function noteLocalWorkspaceActivation(workspaceId: string): void {
  if (workspaceId.length === 0) return;
  locallyActivated.add(workspaceId);
}

export function wasActivatedLocally(workspaceId: string): boolean {
  return locallyActivated.has(workspaceId);
}

let pendingFallbackActivation = false;

export function noteLocalActivationFallback(): void {
  pendingFallbackActivation = true;
}

export function adoptLocalFallbackActivation(workspaceId: string): boolean {
  if (!pendingFallbackActivation) return false;
  pendingFallbackActivation = false;
  if (wasActivatedLocally(workspaceId)) return false;
  noteLocalWorkspaceActivation(workspaceId);
  return true;
}

export function resetLocalWorkspaceActivations(): void {
  locallyActivated.clear();
  pendingFallbackActivation = false;
}
