/** Readers for the loosely typed input and result payloads of tool calls. */

/** `key` as a string, or null when it is missing, not a string, or empty. */
export function nonEmptyStringField(obj: Record<string, unknown>, key: string): string | null {
  const v = obj[key];
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** `v` when it is a string, empty strings included (a legitimate
 *  `old_string`/`new_string` for insert/delete-only diffs). */
export function strOrNull(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

/** `key` as a number, or null when it is missing or not a number. */
export function numberField(obj: Record<string, unknown>, key: string): number | null {
  const v = obj[key];
  return typeof v === "number" ? v : null;
}

/** Pretty-printed JSON, falling back to `String(v)` when `v` cannot be
 *  serialized (a cycle or a BigInt). */
export function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}
