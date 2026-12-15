export function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export function keepIfUnchanged<T>(prev: T, next: T): T {
  return sameJson(prev, next) ? prev : next;
}
