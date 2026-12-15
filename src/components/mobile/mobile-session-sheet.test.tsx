/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { WorkspaceSnapshot } from "@/tauri/types";

const mocks = vi.hoisted(() => ({
  activateTab: vi.fn(),
  activatePane: vi.fn(),
  createTab: vi.fn(),
  launchAgentChatPane: vi.fn(),
  requestCloseTab: vi.fn(),
  setRightPanelTab: vi.fn(),
  error: vi.fn(),
  onOpenChange: vi.fn(),
}));
vi.mock("@/tauri/commands", () => mocks);
vi.mock("@/lib/close-guard", () => ({ requestCloseTab: mocks.requestCloseTab }));
vi.mock("@/lib/toast", () => ({ toast: { error: mocks.error } }));
vi.mock("@/stores/app-store", () => ({
  useAppStore: (selector: (state: unknown) => unknown) =>
    selector({ appState: { pane_statuses: { p2: "permission" } } }),
}));
vi.mock("@/stores/editor-store", () => ({
  useEditorStore: (selector: (state: unknown) => unknown) =>
    selector({ tabs: { editor: { isDirty: true } } }),
}));
vi.mock("@/stores/ui-store", () => ({
  useUIStore: {
    getState: () => ({ setRightPanelTab: mocks.setRightPanelTab }),
  },
}));
vi.mock("@/components/layout/PaneNode", () => ({ PaneNode: () => null }));
vi.mock("@/lib/agent-chat/launch-pane", () => ({
  launchAgentChatPane: mocks.launchAgentChatPane,
}));

import { MobileSessionSheet } from "./mobile-session-sheet";

const workspace = {
  workspace_id: "ws",
  title: "Mobile work",
  active_tab_id: "split",
  active_surface_id: "surface",
  tabs: [
    {
      tab_id: "split",
      title: "Main",
      kind: "terminal",
      surface_id: "surface",
      browser_id: null,
      icon: null,
    },
    {
      tab_id: "editor",
      title: "app.ts",
      kind: "editor",
      surface_id: null,
      browser_id: null,
      icon: null,
    },
    {
      tab_id: "diff",
      title: "Diff",
      kind: "diff",
      surface_id: null,
      browser_id: null,
      icon: null,
    },
  ],
  surfaces: [
    {
      surface_id: "surface",
      title: "Main",
      active_pane_id: "p1",
      root: {
        kind: "split",
        pane_id: "root",
        direction: "horizontal",
        child_sizes: [0.5, 0.5],
        children: [
          {
            kind: "terminal",
            pane_id: "p1",
            session_id: "s1",
            title: "Terminal",
          },
          {
            kind: "browser",
            pane_id: "p2",
            browser_id: "b1",
            title: "Preview",
            url: "about:blank",
          },
        ],
      },
    },
  ],
} as WorkspaceSnapshot;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.activateTab.mockResolvedValue(undefined);
  mocks.activatePane.mockResolvedValue(undefined);
  mocks.createTab.mockResolvedValue("terminal-tab");
  mocks.launchAgentChatPane.mockResolvedValue("chat-pane");
  mocks.requestCloseTab.mockResolvedValue(undefined);
});
afterEach(cleanup);

function sheet(
  props: Partial<Parameters<typeof MobileSessionSheet>[0]> = {},
) {
  return (
    <MobileSessionSheet
      workspace={workspace}
      open
      onOpenChange={mocks.onOpenChange}
      {...props}
    />
  );
}

function show(props: Partial<Parameters<typeof MobileSessionSheet>[0]> = {}) {
  return render(sheet(props));
}

describe("MobileSessionSheet", () => {
  it("offers direct session actions and waits for a new chat before returning to it", async () => {
    let done!: (id: string) => void;
    mocks.launchAgentChatPane.mockReturnValueOnce(new Promise((resolve) => { done = resolve; }));
    show();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByText("CLI agents")).not.toBeInTheDocument();
    const newChat = screen.getByRole("button", { name: "New chat" });
    fireEvent.click(newChat);
    fireEvent.click(newChat);
    expect(mocks.launchAgentChatPane).toHaveBeenCalledOnce();
    expect(mocks.launchAgentChatPane).toHaveBeenCalledWith("ws", "claude", null, "new_tab");
    expect(screen.getByRole("button", { name: "Terminal" })).toBeDisabled();
    expect(mocks.onOpenChange).not.toHaveBeenCalled();
    await act(async () => done("chat-pane"));
    expect(mocks.setRightPanelTab).toHaveBeenCalledWith("ws", null);
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("uses the browser tool without splitting the active pane", () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Browser" }));
    expect(mocks.setRightPanelTab).toHaveBeenCalledWith("ws", "browser");
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false);
    expect(mocks.createTab).not.toHaveBeenCalled();
  });

  it("can retry a failed terminal launch without losing the sheet", async () => {
    mocks.createTab.mockRejectedValueOnce(new Error("Disconnected"));
    show();
    const button = screen.getByRole("button", { name: "Terminal" });
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeEnabled());
    expect(mocks.onOpenChange).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(mocks.onOpenChange).toHaveBeenCalledWith(false));
    expect(mocks.createTab).toHaveBeenCalledWith("ws", "terminal");
  });

  it("returns focus to the supplied title button when the sheet closes", async () => {
    const trigger = document.createElement("button");
    document.body.append(trigger);
    trigger.focus();
    const returnFocusRef = { current: trigger };
    const view = show({ returnFocusRef });
    view.rerender(sheet({ open: false, returnFocusRef }));
    await waitFor(() => expect(trigger).toHaveFocus());
    trigger.remove();
  });

  it("dismisses when the launcher activates a different tab", () => {
    const view = show();
    view.rerender(sheet({ workspace: { ...workspace, active_tab_id: "new-chat" } }));
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("does not dismiss midway through its own pending pane selection", async () => {
    let resolvePane!: () => void;
    mocks.activatePane.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolvePane = resolve;
      }),
    );
    const view = show({ workspace: { ...workspace, active_tab_id: "editor" } });
    fireEvent.click(screen.getByRole("button", { name: "Open Preview" }));
    await waitFor(() => expect(mocks.activatePane).toHaveBeenCalledWith("p2"));
    view.rerender(sheet());
    expect(mocks.onOpenChange).not.toHaveBeenCalled();
    await act(async () => resolvePane());
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("shows all tab kinds, split leaves, selected state and unsaved/status text", () => {
    show();
    expect(
      screen.getByRole("button", { name: "Open Terminal" }),
    ).toHaveAttribute("aria-current", "true");
    expect(
      screen.getByRole("button", { name: "Open Preview" }),
    ).not.toHaveAttribute("aria-current");
    expect(
      screen.getByRole("button", { name: "Open app.ts" }),
    ).toHaveTextContent("Unsaved changes");
    expect(screen.getByRole("button", { name: "Open Diff" })).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Open Preview" }),
    ).toHaveTextContent("Needs you");
  });

  it("waits for tab activation before selecting a split leaf and closing the panel", async () => {
    let resolveTab!: () => void;
    mocks.activateTab.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveTab = resolve;
      }),
    );
    show();
    fireEvent.click(screen.getByRole("button", { name: "Open Preview" }));
    expect(mocks.activateTab).toHaveBeenCalledWith("ws", "split");
    expect(mocks.activatePane).not.toHaveBeenCalled();
    expect(mocks.setRightPanelTab).not.toHaveBeenCalled();
    await act(async () => resolveTab());
    expect(mocks.activatePane).toHaveBeenCalledWith("p2");
    expect(mocks.setRightPanelTab).toHaveBeenCalledWith("ws", null);
    expect(mocks.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("opens an editor without attempting to select a nonexistent pane", async () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Open app.ts" }));
    await waitFor(() => expect(mocks.onOpenChange).toHaveBeenCalledWith(false));
    expect(mocks.activateTab).toHaveBeenCalledWith("ws", "editor");
    expect(mocks.activatePane).not.toHaveBeenCalled();
  });

  it("keeps the sheet and panel open when pane activation fails", async () => {
    mocks.activatePane.mockRejectedValueOnce(new Error("Disconnected"));
    show();
    fireEvent.click(screen.getByRole("button", { name: "Open Preview" }));
    await waitFor(() =>
      expect(mocks.error).toHaveBeenCalledWith("Could not open session", {
        description: "Error: Disconnected",
      }),
    );
    expect(mocks.setRightPanelTab).not.toHaveBeenCalled();
    expect(mocks.onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Open Preview" })).toBeEnabled();
  });

  it("keeps a dirty editor open when discarding changes is declined", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    try {
      show();
      fireEvent.click(screen.getByRole("button", { name: "Close app.ts" }));
      expect(confirm).toHaveBeenCalledOnce();
      expect(mocks.requestCloseTab).not.toHaveBeenCalled();
      expect(mocks.onOpenChange).not.toHaveBeenCalled();
    } finally {
      confirm.mockRestore();
    }
  });

  it("checks a split session for running work before closing", async () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Close Main" }));
    await waitFor(() => expect(mocks.requestCloseTab).toHaveBeenCalledWith("ws", "split"));
  });

  it("reports failed close without dismissing or activating another session", async () => {
    mocks.requestCloseTab.mockRejectedValueOnce(new Error("Close failed"));
    show();
    fireEvent.click(screen.getByRole("button", { name: "Close Diff" }));
    await waitFor(() =>
      expect(mocks.error).toHaveBeenCalledWith("Could not close session", {
        description: "Error: Close failed",
      }),
    );
    expect(mocks.requestCloseTab).toHaveBeenCalledWith("ws", "diff");
    expect(mocks.activateTab).not.toHaveBeenCalled();
    expect(mocks.onOpenChange).not.toHaveBeenCalled();
  });
});
