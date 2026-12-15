import { describe, it, expect } from "vitest";

import { updateAppShortcuts, isAppShortcut } from "./app-shortcuts";
import { matchesKeyCombo } from "./keybind-utils";

function keyEvent(partial: Partial<KeyboardEvent>): KeyboardEvent {
  return {
    key: partial.key ?? "",
    ctrlKey: partial.ctrlKey ?? false,
    shiftKey: partial.shiftKey ?? false,
    altKey: partial.altKey ?? false,
  } as KeyboardEvent;
}

describe("isAppShortcut", () => {
  it("intercepts a Space-bound app shortcut (event.key is ' ')", () => {
    updateAppShortcuts({ commandPalette: "Space" });
    const ev = keyEvent({ key: " " });
    expect(matchesKeyCombo(ev, "Space")).toBe(true);
    expect(isAppShortcut(ev)).toBe(true);
  });

  it("still matches a normal Ctrl combo", () => {
    updateAppShortcuts({ commandPalette: "Ctrl+K" });
    expect(isAppShortcut(keyEvent({ key: "k", ctrlKey: true }))).toBe(true);
    expect(isAppShortcut(keyEvent({ key: "k" }))).toBe(false);
  });

  it("leaves `non-terminal` and `terminal` bindings to the pty", () => {
    updateAppShortcuts({ commandPalette: "Ctrl+K" });
    expect(isAppShortcut(keyEvent({ key: "F2" }))).toBe(false);
    // …as must the shortcuts xterm handles itself.
    expect(
      isAppShortcut(keyEvent({ key: "C", ctrlKey: true, shiftKey: true })),
    ).toBe(false);
    updateAppShortcuts({ renameWorkspace: "F6" });
    expect(isAppShortcut(keyEvent({ key: "F6" }))).toBe(false);
    updateAppShortcuts({ commandPalette: "F6" });
    expect(isAppShortcut(keyEvent({ key: "F6" }))).toBe(true);
  });

  it("lets a focused terminal keep Ctrl+W for delete-word", () => {
    updateAppShortcuts({});
    expect(isAppShortcut(keyEvent({ key: "w", ctrlKey: true }))).toBe(false);
    expect(
      isAppShortcut(keyEvent({ key: "W", ctrlKey: true, shiftKey: true })),
    ).toBe(true);
  });

  it("leaves native shortcuts out of the intercept list", () => {
    updateAppShortcuts({});
    expect(
      isAppShortcut(keyEvent({ key: "r", ctrlKey: true, altKey: true })),
    ).toBe(false);
    expect(isAppShortcut(keyEvent({ key: "r", ctrlKey: true }))).toBe(true);
  });
});

describe("isAppShortcut — toggleWorkspaceDetails", () => {
  it("only claims the key while the card's host is mounted", async () => {
    const { useUIStore } = await import("@/stores/ui-store");
    updateAppShortcuts({ toggleWorkspaceDetails: "Ctrl+U" });
    const ev = keyEvent({ key: "u", ctrlKey: true });

    useUIStore.setState({ workspaceDetailsHosted: false });
    expect(isAppShortcut(ev)).toBe(false);

    useUIStore.setState({ workspaceDetailsHosted: true });
    expect(isAppShortcut(ev)).toBe(true);
  });
});
