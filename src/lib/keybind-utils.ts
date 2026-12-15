const MODIFIER_KEYS = new Set([
  "Control", "Shift", "Alt", "Meta",
  "CapsLock", "NumLock", "ScrollLock",
]);

export function normalizeKeyCombo(event: KeyboardEvent): string {
  if (MODIFIER_KEYS.has(event.key)) return "";

  const parts: string[] = [];
  if (event.altKey) parts.push("Alt");
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.shiftKey) parts.push("Shift");

  parts.push(normalizeKeyName(event.key));
  return parts.join("+");
}

export function normalizeKeyName(key: string): string {
  if (key === " ") return "Space";
  if (key.length === 1 && /[a-zA-Z]/.test(key)) return key.toUpperCase();
  if (key.length === 1 && /[0-9]/.test(key)) return key;
  if (key.length === 1) return key;

  const named: Record<string, string> = {
    Escape: "Escape",
    Enter: "Enter",
    Tab: "Tab",
    Backspace: "Backspace",
    Delete: "Delete",
    Space: "Space",
    " ": "Space",
    ArrowUp: "ArrowUp",
    ArrowDown: "ArrowDown",
    ArrowLeft: "ArrowLeft",
    ArrowRight: "ArrowRight",
    Home: "Home",
    End: "End",
    PageUp: "PageUp",
    PageDown: "PageDown",
    Insert: "Insert",
  };

  for (let i = 1; i <= 12; i++) named[`F${i}`] = `F${i}`;

  return named[key] ?? key;
}

export interface ParsedKeyCombo {
  alt: boolean;
  ctrl: boolean;
  shift: boolean;
  key: string;
}

export function parseKeyCombo(combo: string): ParsedKeyCombo {
  let rest = combo;
  let alt = false;
  let ctrl = false;
  let shift = false;
  for (;;) {
    if (rest.startsWith("Alt+")) {
      alt = true;
      rest = rest.slice(4);
    } else if (rest.startsWith("Ctrl+")) {
      ctrl = true;
      rest = rest.slice(5);
    } else if (rest.startsWith("Shift+")) {
      shift = true;
      rest = rest.slice(6);
    } else {
      break;
    }
  }
  return { alt, ctrl, shift, key: rest };
}

export function matchesKeyCombo(event: KeyboardEvent, combo: string): boolean {
  if (!combo) return false;
  const parsed = parseKeyCombo(combo);
  if (event.altKey !== parsed.alt) return false;
  if (event.ctrlKey !== parsed.ctrl) return false;
  if (event.shiftKey !== parsed.shift) return false;
  return normalizeKeyName(event.key) === parsed.key;
}

export function isModifierOnly(event: KeyboardEvent): boolean {
  return MODIFIER_KEYS.has(event.key);
}

/** Whether this client runs on macOS, where combos read ⌘ instead of Ctrl. */
export const IS_MAC =
  typeof navigator !== "undefined" && /mac/i.test(navigator.platform);

/**
 * The "send" chord as a user would type it here: ⌘↵ on macOS, Ctrl+↵
 * everywhere else. Handlers accept either modifier; this is only the
 * label, so a Linux user is not taught a key their keyboard lacks.
 */
export function modEnterLabel(
  platform: string = typeof navigator !== "undefined" ? navigator.platform : "",
): string {
  return /mac/i.test(platform) ? "⌘↵" : "Ctrl+↵";
}
