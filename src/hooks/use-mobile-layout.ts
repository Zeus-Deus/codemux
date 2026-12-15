import { useEffect, useSyncExternalStore } from "react";
import { softwareKeyboard } from "./use-software-keyboard";

// Only browser clients adapt: resizing a native desktop window preserves its UI.
export function mobileLayoutAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    !(
      "__TAURI_INTERNALS__" in window &&
      !(window as Window & { __CODEMUX_REMOTE__?: boolean })
        .__CODEMUX_REMOTE__ &&
      document.documentElement.dataset.browserClient !== "true"
    )
  );
}
// A touch-first tablet can cross 1024px on rotation. Changing shells
// there would unmount the focused editor and its keyboard mid-draft.
export const MOBILE_LAYOUT_QUERY =
  "(max-width: 1023px), (pointer: coarse) and (hover: none) and (max-width: 1376px)";

// A long transcript can have hundreds of tool cards. Share one live
// media query instead of allocating one on every snapshot read.
let media: MediaQueryList | null = null;
const listeners = new Set<() => void>();
function notify() {
  for (const listener of listeners) listener();
}
function subscribe(callback: () => void) {
  if (!mobileLayoutAvailable() || typeof window.matchMedia !== "function") return () => {};
  if (!media) {
    media = window.matchMedia(MOBILE_LAYOUT_QUERY);
    media.addEventListener("change", notify);
  }
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
    if (listeners.size) return;
    media?.removeEventListener("change", notify);
    media = null;
  };
}
export function isMobileLayout(): boolean {
  return mobileLayoutAvailable() && typeof window.matchMedia === "function" &&
    (media ?? window.matchMedia(MOBILE_LAYOUT_QUERY)).matches;
}
export function useMobileLayout(): boolean {
  return useSyncExternalStore(subscribe, isMobileLayout, () => false);
}

/** Follow the keyboard's visible viewport without disabling accessibility zoom. */
export function useMobileViewport() {
  const mobile = useMobileLayout();
  useEffect(() => {
    if (!mobile) return;
    const root = document.documentElement;
    root.dataset.mobile = "true";
    const viewport = window.visualViewport;
    let frame: number | null = null;
    let revealFrame: number | null = null;
    // The browser may have scrolled the input into view before the keyboard
    // reduced the height of its form. Recheck after layout, only on resize
    // or focus, so a deliberate scroll away from the field stays put.
    const revealField = () => {
      if (root.dataset.keyboard !== "true" || revealFrame !== null) return;
      revealFrame = requestAnimationFrame(() => {
        revealFrame = null;
        const field = document.activeElement;
        if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) ||
            root.dataset.keyboard !== "true" || (viewport && Math.abs(viewport.scale - 1) > 0.01)) return;
        if (field.hasAttribute("data-composer-input")) {
          // A shrinking textarea doesn't reveal its caret until the next
          // keystroke. Keep a draft's end visible without moving a selection.
          if (field.selectionStart === field.value.length) field.scrollTop = field.scrollHeight;
          return;
        }
        // A visible search box is only useful if a result fits below it.
        const searchHeader = field.closest<HTMLElement>("[data-mobile-search-header]");
        if (searchHeader) {
          searchHeader.scrollIntoView({ block: "start", behavior: "instant" });
          return;
        }
        const bounds = field.getBoundingClientRect();
        let top = viewport?.offsetTop ?? 0;
        let bottom = top + (viewport?.height ?? window.innerHeight);
        // A field can be inside the viewport but clipped by the scroll
        // area under a pinned page header or above a form's actions.
        for (let parent = field.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
          if (getComputedStyle(parent).overflowY === "visible") continue;
          const box = parent.getBoundingClientRect();
          if (!box.height) continue;
          top = Math.max(top, box.top);
          bottom = Math.min(bottom, box.bottom);
        }
        if (bounds.height && bottom > top && (bounds.top < top || bounds.bottom > bottom)) {
          field.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        }
      });
    };
    const write = () => {
      frame = null;
      // Pinch zoom must remain native; don't resize/reflow the application while zooming.
      if (viewport && Math.abs(viewport.scale - 1) > 0.01) return;
      if (viewport && viewport.height <= 0) return;
      // iOS scrolls the visual viewport (offsetTop) while the keyboard
      // animates in; the fixed shell follows both values. Writes are skipped
      // when unchanged so a burst of identical events never restyles.
      const visibleHeight = viewport?.height ?? window.innerHeight;
      const height = `${visibleHeight}px`;
      const top = `${Math.max(0, viewport?.offsetTop ?? 0)}px`;
      const resized = root.style.getPropertyValue("--mobile-height") !== height;
      if (resized) {
        root.style.setProperty("--mobile-height", height);
        // Safari's height media queries still include the keyboard. Below
        // this point a header, two composer rows and one suggestion won't fit.
        root.toggleAttribute("data-short-viewport", visibleHeight < 228);
      }
      if (root.style.getPropertyValue("--mobile-top") !== top) {
        root.style.setProperty("--mobile-top", top);
      }
      const keyboard = softwareKeyboard.getSnapshot() ? "true" : "false";
      if (root.dataset.keyboard !== keyboard) root.dataset.keyboard = keyboard;
      if (resized) revealField();
    };
    // A resize and a scroll usually land together; apply them in one frame.
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(write);
    };
    const resume = () => {
      if (document.visibilityState === "hidden") return;
      softwareKeyboard.update();
      schedule();
    };
    const unsubscribe = softwareKeyboard.subscribe(schedule);
    write();
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("pageshow", resume);
    document.addEventListener("visibilitychange", resume);
    document.addEventListener("focusin", revealField);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      if (revealFrame !== null) cancelAnimationFrame(revealFrame);
      unsubscribe();
      delete root.dataset.mobile;
      delete root.dataset.keyboard;
      root.removeAttribute("data-short-viewport");
      root.style.removeProperty("--mobile-height");
      root.style.removeProperty("--mobile-top");
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("pageshow", resume);
      document.removeEventListener("visibilitychange", resume);
      document.removeEventListener("focusin", revealField);
    };
  }, [mobile]);
}
