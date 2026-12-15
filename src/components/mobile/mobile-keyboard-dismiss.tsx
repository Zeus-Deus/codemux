import { Keyboard } from "lucide-react";

/** Multiline fields need a way to leave the keyboard without submitting. */
export function MobileKeyboardDismiss() {
  return (
    <button
      type="button"
      className="mobile-keyboard-dismiss"
      aria-label="Hide keyboard"
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      }}
    >
      <Keyboard size={19} aria-hidden />
    </button>
  );
}
