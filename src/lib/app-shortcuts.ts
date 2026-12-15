import { resolveKeybinds } from "@/hooks/use-resolved-keybinds";
import { parseKeyCombo, normalizeKeyName } from "@/lib/keybind-utils";
import { allKeybindEntries } from "@/lib/keybind-registry";
import { isAppShortcutApplicable } from "@/lib/app-shortcut-applicability";

export interface AppShortcut {
  actionId: string;
  key: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
}

let _cached: AppShortcut[] = [];
let _lastOverrides: Record<string, string> | null = null;

let _lastEntries: readonly unknown[] | null = null;

export function updateAppShortcuts(overrides: Record<string, string>) {
  const entries = allKeybindEntries();
  if (overrides === _lastOverrides && entries === _lastEntries) return;
  _lastOverrides = overrides;
  _lastEntries = entries;

  const resolved = resolveKeybinds(overrides);
  const shortcuts: AppShortcut[] = [];

  for (const [id, entry] of resolved.keybindMap) {
    // `terminal` shortcuts are handled inside xterm, and `non-terminal` ones
    // deliberately yield to a focused pty — neither belongs in the list of
    // combos the terminal has to give up. `composer` ones only exist inside a
    // focused chat composer, so a terminal never needs to yield them.
    // `native` ones are consumed by the desktop app before the page sees them.
    const reg = allKeybindEntries().find((e) => e.id === id);
    if (reg?.when === "terminal" || reg?.when === "non-terminal" || reg?.when === "composer") continue;
    if (reg?.native) continue;
    if (!entry.activeKeys) continue;

    const parsed = parseKeyCombo(entry.activeKeys);
    shortcuts.push({
      actionId: id,
      key: parsed.key.toLowerCase(),
      ctrl: parsed.ctrl,
      shift: parsed.shift,
      alt: parsed.alt,
    });
  }

  _cached = shortcuts;
}

updateAppShortcuts({});

/**
 * Check if a keyboard event matches an applicable app-level shortcut.
 * Used by xterm's attachCustomKeyEventHandler to decide whether
 * to let the event bubble (return false) or keep it (return true).
 */
export function isAppShortcut(event: KeyboardEvent): boolean {
  const key = normalizeKeyName(event.key).toLowerCase();
  const shortcut = _cached.find(
    (s) =>
      s.key === key &&
      s.ctrl === event.ctrlKey &&
      s.shift === event.shiftKey &&
      s.alt === event.altKey,
  );
  return !!shortcut && isAppShortcutApplicable(shortcut.actionId);
}
