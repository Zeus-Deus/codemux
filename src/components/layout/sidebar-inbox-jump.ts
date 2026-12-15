export const DEFAULT_JUMP_MODIFIER = "Alt";

export const MAX_JUMP_HINTS = 9;

let jumpTargets: readonly string[] = [];

export function setJumpTargets(ids: readonly string[]): void {
  jumpTargets = ids;
}

export function getJumpTarget(n: number): string | null {
  if (!Number.isInteger(n) || n < 1) return null;
  return jumpTargets[n - 1] ?? null;
}
