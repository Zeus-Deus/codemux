/** An error's message as-is: `Error.message`, or `String(err)` for anything
 *  else (Tauri commands reject with plain strings). Unlike `errorMessage` in
 *  `@/lib/toast`, nothing is stripped or substituted. */
export function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
