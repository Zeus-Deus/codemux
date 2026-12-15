let sequence = 0;

export function beginRemoteNavigation(): number {
  return ++sequence;
}

export function isCurrentRemoteNavigation(candidate: number): boolean {
  return candidate === sequence;
}
