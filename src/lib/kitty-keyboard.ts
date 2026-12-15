/**
 * Functional keys that get CSI u encoding when modified.
 * Escape is intentionally omitted — handled by the interrupt handler.
 * Arrow/Home/End/etc are omitted — xterm.js already encodes them with modifiers.
 *
 * Enter, Tab, and Space are encoded unconditionally (like Ghostty, Kitty, WezTerm).
 * Backspace is only encoded when Kitty mode is active (kittyLevel > 0), so that
 * the backward-kill-word keybind (Ctrl+Backspace → \x17) works in plain shells.
 */
export const KITTY_FUNCTIONAL_KEYS: ReadonlyMap<string, number> = new Map([
  ["Enter", 13],
  ["Tab", 9],
  ["Backspace", 127],
  [" ", 32],
]);

export const BACKSPACE_CODEPOINT = 127;

export function csiUModifier(ev: {
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}): number {
  return (
    1 +
    (ev.shiftKey ? 1 : 0) +
    (ev.altKey ? 2 : 0) +
    (ev.ctrlKey ? 4 : 0) +
    (ev.metaKey ? 8 : 0)
  );
}

export function csiUSequence(codepoint: number, mod: number): string {
  return `\x1b[${codepoint};${mod}u`;
}

export interface KittyScanResult {
  hasQuery: boolean;
  pushValues: number[];
  popCount: number;
  hasDAQuery: boolean;
}

export function scanKittySequences(str: string): KittyScanResult {
  const hasQuery = /\x1b\[\?u/.test(str);

  const pushValues: number[] = [];
  for (const m of str.matchAll(/\x1b\[>([0-9]+)u/g)) {
    pushValues.push(parseInt(m[1], 10));
  }

  let popCount = 0;
  for (const m of str.matchAll(/\x1b\[<([0-9]*)u/g)) {
    popCount += m[1] ? parseInt(m[1], 10) : 1;
  }

  const hasDAQuery = /\x1b\[>?0?c/.test(str);

  return { hasQuery, pushValues, popCount, hasDAQuery };
}

export function applyKittyStack(
  stack: readonly number[],
  pushValues: readonly number[],
  popCount: number,
  resetAll: boolean,
): number[] {
  const newStack = resetAll ? [] : [...stack];
  for (const val of pushValues) {
    newStack.push(val);
  }
  for (let i = 0; i < popCount && newStack.length > 0; i++) {
    newStack.pop();
  }
  return newStack;
}

export function kittyFlags(stack: readonly number[]): number {
  return stack.length > 0 ? stack[stack.length - 1] : 0;
}
