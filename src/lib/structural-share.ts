function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Reconcile `next` against `prev`, reusing `prev`'s references wherever the
 * corresponding subtree is deep-equal. See the module doc comment for why.
 *
 * @returns a value deep-equal to `next`; reference-equal to `prev` when the two
 *          are deep-equal, and reference-equal to `next`'s children wherever
 *          they differ from `prev`.
 */
export function shareStructural<T>(prev: T, next: T): T {
  if (Object.is(prev, next)) return prev;

  const nextIsArray = Array.isArray(next);
  const prevIsArray = Array.isArray(prev);

  if (nextIsArray || prevIsArray) {
    if (!nextIsArray || !prevIsArray) return next;

    const prevArr = prev as unknown[];
    const nextArr = next as unknown[];
    const len = nextArr.length;
    let reconciled: unknown[] | null = prevArr.length === len ? null : new Array(len);
    for (let i = 0; i < len; i++) {
      const child = shareStructural(prevArr[i], nextArr[i]);
      if (reconciled === null && !Object.is(child, prevArr[i])) {
        reconciled = prevArr.slice(0, i);
      }
      if (reconciled !== null) reconciled[i] = child;
    }
    return (reconciled ?? prev) as T;
  }

  if (isPlainObject(next) && isPlainObject(prev)) {
    const prevObj = prev as Record<string, unknown>;
    const nextObj = next as Record<string, unknown>;
    const nextKeys = Object.keys(nextObj);
    const prevKeys = Object.keys(prevObj);
    const prototype = Object.getPrototypeOf(nextObj);
    let reconciled: Record<string, unknown> | null =
      nextKeys.length === prevKeys.length && Object.getPrototypeOf(prevObj) === prototype
        ? null
        : { ...nextObj };
    for (let i = 0; i < nextKeys.length; i++) {
      const key = nextKeys[i];
      const hadKey = Object.prototype.hasOwnProperty.call(prevObj, key);
      const child = hadKey ? shareStructural(prevObj[key], nextObj[key]) : nextObj[key];
      if (reconciled === null && (!hadKey || !Object.is(child, prevObj[key]))) {
        reconciled = { ...nextObj };
        for (let j = 0; j < i; j++) {
          const sharedKey = nextKeys[j];
          reconciled[sharedKey] = prevObj[sharedKey];
        }
      }
      if (reconciled !== null) reconciled[key] = child;
    }
    if (reconciled !== null && prototype === null) Object.setPrototypeOf(reconciled, null);
    return (reconciled ?? prev) as T;
  }

  return next;
}
