import { useRef } from "react";

export function useDraftPickerFocus() {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const target = useRef<HTMLElement | null>(null);

  function noteChoice() {
    if (window.matchMedia?.("(pointer: coarse)").matches) return;
    target.current = triggerRef.current
      ?.closest("[data-chat-landing]")
      ?.querySelector<HTMLElement>("[data-composer-input]") ?? null;
  }

  function focusComposer(event?: Event) {
    const input = target.current;
    target.current = null;
    if (!input?.isConnected) return;
    event?.preventDefault();
    input.focus({ preventScroll: true });
  }

  return { triggerRef, noteChoice, focusComposer };
}
