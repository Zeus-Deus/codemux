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
const query = "(max-width: 1023px)";
function subscribe(callback: () => void) {
  if (typeof window.matchMedia !== "function") return () => {};
  const media = window.matchMedia(query);
  media.addEventListener("change", callback);
  return () => media.removeEventListener("change", callback);
}
export function useMobileLayout(): boolean {
  return useSyncExternalStore(
    subscribe,
    () =>
      mobileLayoutAvailable() &&
      typeof window.matchMedia === "function" &&
      window.matchMedia(query).matches,
    () => false,
  );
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
    const write = () => {
      frame = null;
      // Pinch zoom must remain native; don't resize/reflow the application while zooming.
      if (viewport && Math.abs(viewport.scale - 1) > 0.01) return;
      // iOS scrolls the visual viewport (offsetTop) while the keyboard
      // animates in; the fixed shell follows both values. Writes are skipped
      // when unchanged so a burst of identical events never restyles.
      const height = `${viewport?.height ?? window.innerHeight}px`;
      const top = `${Math.max(0, viewport?.offsetTop ?? 0)}px`;
      if (root.style.getPropertyValue("--mobile-height") !== height) {
        root.style.setProperty("--mobile-height", height);
      }
      if (root.style.getPropertyValue("--mobile-top") !== top) {
        root.style.setProperty("--mobile-top", top);
      }
      const keyboard = softwareKeyboard.getSnapshot() ? "true" : "false";
      if (root.dataset.keyboard !== keyboard) root.dataset.keyboard = keyboard;
    };
    // A resize and a scroll usually land together; apply them in one frame.
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(write);
    };
    const unsubscribe = softwareKeyboard.subscribe(schedule);
    write();
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      unsubscribe();
      delete root.dataset.mobile;
      delete root.dataset.keyboard;
      root.style.removeProperty("--mobile-height");
      root.style.removeProperty("--mobile-top");
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [mobile]);
}
