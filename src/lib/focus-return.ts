import { selectActiveWorkspaceId, useAppStore } from "@/stores/app-store";

/**
 * Giving focus back after an overlay closes.
 *
 * Store-driven overlays (the command palette, Settings) have no trigger for
 * Radix to return to, so focus used to fall to `<body>` and the next
 * keystroke went nowhere. These helpers put it back where it came from, or
 * in the composer the user was working in.
 */

export function currentFocus(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const el = document.activeElement;
  return el instanceof HTMLElement && el !== document.body ? el : null;
}

export function focusIsLost(): boolean {
  return currentFocus() === null;
}

function isShown(el: HTMLElement): boolean {
  return el.getClientRects().length > 0 && !el.closest("[inert]");
}

export function activeComposerInput(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const inputs = [...document.querySelectorAll<HTMLElement>("[data-composer-input]")].filter(isShown);
  if (inputs.length <= 1) return inputs[0] ?? null;
  const state = useAppStore.getState();
  const workspaceId = selectActiveWorkspaceId(state);
  const workspace = state.appState?.workspaces.find((w) => w.workspace_id === workspaceId);
  const surface = workspace?.surfaces.find((s) => s.surface_id === workspace.active_surface_id);
  const paneId = surface?.active_pane_id;
  const inActivePane = paneId
    ? inputs.find((input) => input.closest<HTMLElement>("[data-pane-drop-id]")?.dataset.paneDropId === paneId)
    : undefined;
  return inActivePane ?? inputs[0];
}

export function isTouchScreen(): boolean {
  return typeof window !== "undefined" && (window.matchMedia?.("(pointer: coarse)").matches ?? false);
}

export function composerFallback(): HTMLElement | null {
  return isTouchScreen() ? null : activeComposerInput();
}

function tryFocus(el: HTMLElement | null): boolean {
  if (!el?.isConnected) return false;
  el.focus({ preventScroll: true });
  return document.activeElement === el;
}

export function restoreFocus(origin: HTMLElement | null): boolean {
  return tryFocus(origin) || tryFocus(composerFallback());
}

export function focusWhenRendered(
  find: () => ReadonlyArray<HTMLElement | null>,
  frames = 60,
): void {
  if (typeof requestAnimationFrame === "undefined") return;
  const step = (left: number) => {
    if (!focusIsLost()) return;
    if (find().some(tryFocus)) return;
    if (left > 0) requestAnimationFrame(() => step(left - 1));
  };
  requestAnimationFrame(() => step(frames));
}
