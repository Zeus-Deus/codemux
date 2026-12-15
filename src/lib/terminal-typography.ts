import type { Terminal } from "@xterm/xterm";

export function applyTerminalTypography(
  terminal: Pick<Terminal, "options" | "clearTextureAtlas">,
  family: string,
  size: number,
): boolean {
  const familyChanged = terminal.options.fontFamily !== family;
  const sizeChanged = terminal.options.fontSize !== size;
  if (!familyChanged && !sizeChanged) return false;
  terminal.options.fontFamily = family;
  terminal.options.fontSize = size;
  terminal.clearTextureAtlas();
  return true;
}
