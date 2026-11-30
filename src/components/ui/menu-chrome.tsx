import { cn } from "@/lib/utils";
import { useResolvedKeybinds } from "@/hooks/use-resolved-keybinds";

/**
 * Shared chrome for the app's popup menus (workspace right-click, the footer
 * gear menu, the sidebar project menu and their submenus).
 *
 * These menus share the primitives' surface (`.cm-menu-surface` in
 * `globals.css`: raised surface, 1px ring, one soft shadow) and row metrics:
 * 30px rows, 8px side padding, a radius concentric with the surface's
 * corner, a soft fill on the active row. What the constants add is the
 * 14px leading icon in secondary ink, the sentence-case group labels and the
 * mono keycaps.
 *
 * Every colour here is a design token or a token alpha mix.
 */

/** One 30px menu row (the primitives' row height, fixed rather than a
 *  minimum so a row never grows), with a 14px icon in secondary ink in the
 *  leading slot. */
export const MENU_ROW =
  "h-7.5 gap-2.5 whitespace-nowrap rounded-sm px-2 text-body-sm [&>svg:first-child]:size-3.5 [&>svg:first-child]:shrink-0 [&>svg:first-child]:text-muted-foreground";

/** A 36px row carrying a title plus a mono state line (the device list). */
export const MENU_ROW_TWO_LINE_COMPACT =
  "h-9 gap-2.5 whitespace-nowrap rounded-sm px-2 text-body-sm [&>svg:first-child]:size-3.5 [&>svg:first-child]:shrink-0 [&>svg:first-child]:text-muted-foreground";

/**
 * The destructive tail row. Radix's highlight convention is a surface change,
 * so the red is carried by a red-tinted surface plus red ink rather than by an
 * inverted fill — an inverted destructive row reads as "already committed".
 * `!` so the tint wins over a neutral highlight fill a caller layers on.
 */
export const MENU_ROW_DESTRUCTIVE = cn(
  MENU_ROW,
  "text-bad [&>svg:first-child]:text-bad! focus:text-bad data-highlighted:text-bad",
  "focus:bg-bad-soft! data-highlighted:bg-bad-soft!",
);

/** The quiet 1px rule that still separates the destructive tail (and the
 *  gear menu's groups) where a section label would be too loud. */
export const MENU_SEPARATOR = "mx-2 my-1 h-px bg-line";

/**
 * A group heading inside a menu. Replaces bare dividers within a menu body:
 * a divider says "these are different", a label says what they are. Rendered
 * through the primitives' Label slot, so it is not a menuitem and keyboard
 * navigation skips it.
 */
export const MENU_SECTION_LABEL =
  "flex items-center px-2 pt-1.5 pb-1 text-caption font-medium text-subtle-foreground";

/** Trailing metadata on a row (a username, a device state, a hint). */
export const MENU_ROW_META =
  "ml-auto shrink-0 text-label text-subtle-foreground";

const IS_MAC =
  typeof navigator !== "undefined" && /mac/i.test(navigator.platform);

/** Mac glyphs for the parts of a combo that have one. */
const MAC_GLYPHS: Record<string, string> = {
  ctrl: "⌘",
  cmd: "⌘",
  meta: "⌘",
  shift: "⇧",
  alt: "⌥",
  option: "⌥",
  backspace: "⌫",
  delete: "⌦",
  enter: "↵",
  escape: "⎋",
};

/** Canonical macOS modifier order (⌃⌥⇧⌘), so "Ctrl+Shift+P" reads "⇧⌘P". */
const MAC_MODIFIER_ORDER = ["⌃", "⌥", "⇧", "⌘"];

/**
 * Render a registry combo the way the host platform writes it. Elsewhere in
 * the app (command palette, shortcut editor) combos are shown verbatim as
 * `Ctrl+K`, which is right everywhere except macOS — where the same binding
 * is physically ⌘ and the plus-joined spelling reads as a foreign convention.
 * Non-mac therefore passes through untouched.
 */
export function formatKeyCombo(combo: string): string {
  if (!combo) return "";
  if (!IS_MAC) return combo;
  const parts = combo.split("+").map((p) => p.trim()).filter(Boolean);
  const mods: string[] = [];
  const rest: string[] = [];
  for (const part of parts) {
    const glyph = MAC_GLYPHS[part.toLowerCase()];
    if (glyph && MAC_MODIFIER_ORDER.includes(glyph)) mods.push(glyph);
    else rest.push(glyph ?? part);
  }
  mods.sort(
    (a, b) => MAC_MODIFIER_ORDER.indexOf(a) - MAC_MODIFIER_ORDER.indexOf(b),
  );
  return [...mods, ...rest].join("");
}

/**
 * The platform-formatted combo for a `keybind-registry` action, following the
 * user's rebinds. Empty when the action is unbound, so callers can drop the
 * hint instead of promising a gesture that does nothing.
 */
export function useShortcutLabel(actionId: string | undefined): string {
  const { getKeysForAction } = useResolvedKeybinds();
  return actionId ? formatKeyCombo(getKeysForAction(actionId)) : "";
}

interface KeycapProps {
  /** A `keybind-registry` action id. Resolved through the user's overrides so
   *  a rebound shortcut shows the binding that actually fires. */
  actionId?: string;
  /**
   * A literal combo for a row whose gesture is handled locally rather than
   * through the registry. Only use it for a combo nothing else claims — a
   * display-only keycap that duplicates a registry binding for a different
   * action promises a gesture that does something else entirely, and it can't
   * follow a rebind the way `actionId` does.
   */
  keys?: string;
  className?: string;
}

/**
 * The one keycap used across every restyled menu. Right-aligned, mono at the
 * caption size in quiet ink, and quiet enough that a menu where only half the
 * rows have a binding still reads as a calm column rather than a ragged one.
 */
export function MenuKeycap({ actionId, keys, className }: KeycapProps) {
  const { getKeysForAction } = useResolvedKeybinds();
  const resolved = actionId ? getKeysForAction(actionId) : keys;
  if (!resolved) return null;
  return (
    <kbd
      // Decorative: the combo is a reminder of a gesture, not part of what
      // the item is called, so it stays out of the row's accessible name.
      aria-hidden
      className={cn(
        "ml-auto shrink-0 pl-4 font-mono text-caption font-normal tracking-normal tabular-nums text-subtle-foreground",
        className,
      )}
    >
      {formatKeyCombo(resolved)}
    </kbd>
  );
}
