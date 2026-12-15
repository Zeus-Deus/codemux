import { cn } from "@/lib/utils";
import { IS_MAC } from "@/lib/keybind-utils";
import { useResolvedKeybinds } from "@/hooks/use-resolved-keybinds";

export const MENU_ROW =
  "h-7.5 gap-2.5 whitespace-nowrap rounded-sm px-2 text-body-sm [&>svg:first-child]:size-3.5 [&>svg:first-child]:shrink-0 [&>svg:first-child]:text-muted-foreground";

export const MENU_ROW_TWO_LINE_COMPACT =
  "h-9 gap-2.5 whitespace-nowrap rounded-sm px-2 text-body-sm [&>svg:first-child]:size-3.5 [&>svg:first-child]:shrink-0 [&>svg:first-child]:text-muted-foreground";

export const MENU_ROW_DESTRUCTIVE = cn(
  MENU_ROW,
  "text-bad [&>svg:first-child]:text-bad! focus:text-bad data-highlighted:text-bad",
  "focus:bg-bad-soft! data-highlighted:bg-bad-soft!",
);

export const MENU_SEPARATOR = "mx-2 my-1 h-px bg-line";

export const MENU_SECTION_LABEL =
  "flex items-center px-2 pt-1.5 pb-1 text-caption font-medium text-subtle-foreground";

export const MENU_ROW_META =
  "ml-auto shrink-0 text-label text-subtle-foreground";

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

const MAC_MODIFIER_ORDER = ["⌃", "⌥", "⇧", "⌘"];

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

export function useShortcutLabel(actionId: string | undefined): string {
  const { getKeysForAction } = useResolvedKeybinds();
  return actionId ? formatKeyCombo(getKeysForAction(actionId)) : "";
}

interface KeycapProps {
  actionId?: string;
  keys?: string;
  className?: string;
}

export function MenuKeycap({ actionId, keys, className }: KeycapProps) {
  const { getKeysForAction } = useResolvedKeybinds();
  const resolved = actionId ? getKeysForAction(actionId) : keys;
  if (!resolved) return null;
  return (
    <kbd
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
