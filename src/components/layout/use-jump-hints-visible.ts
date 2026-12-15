import { useEffect, useMemo, useState } from "react";
import { useResolvedKeybinds } from "@/hooks/use-resolved-keybinds";
import { parseKeyCombo } from "@/lib/keybind-utils";
import { DEFAULT_JUMP_MODIFIER } from "./sidebar-inbox-jump";

export function useJumpHintsVisible(): boolean {
  const { keybindMap } = useResolvedKeybinds();
  const jumpModifierKey = useMemo(() => {
    const keys =
      keybindMap.get("workspaceJump1")?.activeKeys ??
      `${DEFAULT_JUMP_MODIFIER}+1`;
    const parsed = parseKeyCombo(keys);
    if (parsed.ctrl) return "Control";
    if (parsed.alt) return "Alt";
    return null;
  }, [keybindMap]);

  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!jumpModifierKey) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === jumpModifierKey) setVisible(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === jumpModifierKey) setVisible(false);
    };
    const clear = () => setVisible(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", clear);
    document.addEventListener("visibilitychange", clear);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", clear);
      document.removeEventListener("visibilitychange", clear);
      setVisible(false);
    };
  }, [jumpModifierKey]);

  return visible;
}
