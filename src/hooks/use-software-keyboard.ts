import { useSyncExternalStore } from "react";

type VirtualKeyboardLike = EventTarget & {
  readonly boundingRect: { readonly height: number };
  readonly overlaysContent: boolean;
};

type KeyboardWindow = EventTarget &
  Pick<Window, "innerHeight" | "visualViewport"> & {
    readonly matchMedia?: Window["matchMedia"];
    readonly navigator: Navigator & { readonly virtualKeyboard?: VirtualKeyboardLike };
  };

/** Larger than a collapsing URL bar or an iPad hardware-keyboard shortcut
 *  bar (both under ~100px), smaller than any phone keyboard in landscape. */
export const SOFTWARE_KEYBOARD_THRESHOLD = 150;

/**
 * Tracks whether an on-screen keyboard is covering the page. Only touch
 * (coarse-pointer) devices are considered, so desktop and hardware-keyboard
 * typing never change behavior.
 */
export function createSoftwareKeyboardStore(win: KeyboardWindow | undefined) {
  const listeners = new Set<() => void>();
  // Tallest visual viewport seen at each width. With
  // `interactive-widget=resizes-content` Android shrinks `innerHeight`
  // along with the keyboard, so the drop is measured against this instead.
  // Keyed by width so rotating back still compares to that orientation.
  const tallest = new Map<number, number>();
  let previousWidth = 0;
  let open = false;

  const measure = (): boolean => {
    if (!win || typeof win.matchMedia !== "function") return false;
    if (!win.matchMedia("(pointer: coarse)").matches) return false;
    // Chromium only reports geometry in overlay mode; the app keeps the
    // browser's own resizing, so fall through to the viewport otherwise.
    const keyboard = win.navigator.virtualKeyboard;
    if (keyboard && (keyboard.overlaysContent || keyboard.boundingRect.height > 0)) {
      return keyboard.boundingRect.height > 0;
    }
    const viewport = win.visualViewport;
    if (!viewport) return false;
    // Pinch zoom and transient zero sizes during suspension tell us
    // nothing about the keyboard. Keep the last reliable answer.
    if (Math.abs(viewport.scale - 1) > 0.01 || viewport.height <= 0 || viewport.width <= 0) return open;
    const width = Math.round(viewport.width);
    const height = Math.round(viewport.height);
    // On the first rotation with Android's keyboard already up, both
    // viewports arrive shortened. The old width is the unobscured height
    // in the new orientation. Allow for the address bar on the other axis,
    // but don't carry a phone's dimensions across an unrelated resize.
    const rotated = open && width !== previousWidth &&
      Math.abs(width - (tallest.get(previousWidth) ?? 0)) < SOFTWARE_KEYBOARD_THRESHOLD;
    const baseline = Math.max(tallest.get(width) ?? (rotated ? previousWidth : 0), height);
    previousWidth = width;
    tallest.set(width, baseline);
    // iOS keeps the layout viewport (`innerHeight`) and only shrinks the
    // visual one, which also covers a keyboard already open at mount.
    return Math.max(win.innerHeight, baseline) - height > SOFTWARE_KEYBOARD_THRESHOLD;
  };

  const update = () => {
    const next = measure();
    if (next === open) return;
    open = next;
    for (const listener of [...listeners]) listener();
  };

  const subscribe = (listener: () => void) => {
    if (!win) return () => {};
    if (listeners.size === 0) {
      open = measure();
      win.visualViewport?.addEventListener("resize", update);
      win.addEventListener("resize", update);
      win.navigator.virtualKeyboard?.addEventListener("geometrychange", update);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size > 0) return;
      win.visualViewport?.removeEventListener("resize", update);
      win.removeEventListener("resize", update);
      win.navigator.virtualKeyboard?.removeEventListener("geometrychange", update);
    };
  };

  return { subscribe, getSnapshot: () => open, update };
}

export const softwareKeyboard = createSoftwareKeyboardStore(
  typeof window === "undefined" ? undefined : window,
);

/** True while a touch device's on-screen keyboard is up. */
export function useSoftwareKeyboardOpen(): boolean {
  return useSyncExternalStore(
    softwareKeyboard.subscribe,
    softwareKeyboard.getSnapshot,
    () => false,
  );
}
