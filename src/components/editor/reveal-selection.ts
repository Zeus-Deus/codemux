export function revealSelection(
  line: { from: number; to: number },
  column: number | undefined,
  endColumn: number | undefined,
): { anchor: number; head: number } {
  const anchor = Math.min(line.to, line.from + Math.max(0, (column ?? 1) - 1));
  const head =
    endColumn != null
      ? Math.max(anchor, Math.min(line.to, line.from + endColumn - 1))
      : anchor;
  return { anchor, head };
}
