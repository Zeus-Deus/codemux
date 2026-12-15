import { formatKeyCombo } from "@/components/ui/menu-chrome";
import { useResolvedKeybinds } from "@/hooks/use-resolved-keybinds";
import { normalizeKeyCombo } from "@/lib/keybind-utils";

export function useStopTooltip(): string {
  const keys = useResolvedKeybinds().getKeysForAction("interruptAgent");
  if (!keys) return "Stop";
  return `Stop (${formatKeyCombo(keys).replace(/\bEscape\b/, "Esc")})`;
}

export function isInterruptKey(
  event: KeyboardEvent,
  boundKeys: string,
  draft: string,
): boolean {
  if (event.repeat || !boundKeys) return false;
  const combo = normalizeKeyCombo(event);
  if (!combo) return false;
  if (combo === boundKeys) return true;
  return (
    combo === "Ctrl+C" &&
    draft.length === 0 &&
    !window.getSelection()?.toString()
  );
}

export function interruptUnlessClaimed(event: KeyboardEvent, onStop: () => void): void {
  setTimeout(() => {
    if (!event.defaultPrevented) onStop();
  }, 0);
}
