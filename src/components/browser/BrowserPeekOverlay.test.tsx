/// <reference types="@testing-library/jest-dom/vitest" />
import { mockMobileLayout } from "@/components/mobile/test-layout";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { TooltipProvider } from "@/components/ui/tooltip";
import { useAppStore } from "@/stores/app-store";
import { DEFAULT_PEEK_SIZE, useBrowserPeekStore } from "@/stores/browser-peek-store";
import { useUIStore } from "@/stores/ui-store";
import type { AgentBrowserSession, AppStateSnapshot, WorkspaceSnapshot } from "@/tauri/types";

// The overlay's job is positioning/promote/close chrome — the actual
// screencast stream is BrowserPane's concern (WebSocket + canvas, not
// testable in jsdom without heavy mocking). Stub it to a sentinel so we
// can assert the props the overlay hands it.
vi.mock("@/components/browser/BrowserPane", () => ({
  BrowserPane: (props: Record<string, unknown>) => {
    mocks.onStatusChange = props.onStatusChange as typeof mocks.onStatusChange;
    return (
      <div
        data-testid="browser-pane-stub"
        data-browser-id={props.browserId as string}
        data-workspace-id={props.workspaceId as string}
        data-hide-toolbar={String(props.hideToolbar)}
      />
    );
  },
}));

const mocks = vi.hoisted(() => ({
  guiChrome: true,
  dockBrowserInRightPanel: vi.fn().mockResolvedValue(undefined),
  onStatusChange: undefined as undefined | ((status: string) => void),
  toastError: vi.fn(),
}));

vi.mock("@/lib/toast", () => ({
  toast: { error: (...a: unknown[]) => mocks.toastError(...a) },
}));

vi.mock("@/hooks/use-gui-chrome", () => ({
  useGuiChrome: () => mocks.guiChrome,
}));

vi.mock("@/tauri/commands", () => ({
  dockBrowserInRightPanel: (...a: unknown[]) =>
    mocks.dockBrowserInRightPanel(...a),
}));

import { BrowserPeekOverlay } from "./BrowserPeekOverlay";
import { peekBottomOffset } from "@/components/peek/PeekShell";

function makeWorkspace(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  return {
    workspace_id: "ws-1",
    title: "Test",
    workspace_type: "standard",
    cwd: "/path/to/project",
    git_branch: "main",
    git_ahead: 0,
    git_behind: 0,
    git_additions: 0,
    git_deletions: 0,
    git_changed_files: 0,
    notification_count: 0,
    notifications_muted: false,
    latest_agent_state: null,
    worktree_path: null,
    project_root: null,
    pr_number: null,
    pr_state: null,
    pr_url: null,
    linked_issue: null,
    tabs: [],
    active_tab_id: "",
    active_surface_id: "ws-1-surface",
    surfaces: [
      {
        surface_id: "ws-1-surface",
        title: "Main",
        active_pane_id: "pane-1",
        root: { kind: "terminal", pane_id: "pane-1", session_id: "sess-1", title: "Terminal" },
      },
    ],
    ...overrides,
  };
}

function makeSession(overrides: Partial<AgentBrowserSession> = {}): AgentBrowserSession {
  return {
    session_id: "abs-1",
    workspace_id: "ws-1",
    cli_session_name: "ws-abc123",
    stream_url: "ws://localhost:9223",
    current_url: "https://example.com/dashboard",
    is_active: true,
    pane_id: null,
    browser_id: null,
    user_dismissed: false,
    ...overrides,
  };
}

function setAppState(sessions: AgentBrowserSession[] = [], workspaceOverrides: Partial<WorkspaceSnapshot> = {}) {
  const ws = makeWorkspace(workspaceOverrides);
  useAppStore.setState({
    appState: {
      schema_version: 1,
      active_workspace_id: ws.workspace_id,
      workspaces: [ws],
      terminal_sessions: [],
      browser_sessions: [],
      agent_browser_sessions: sessions,
      notifications: [],
      detected_ports: [],
      pane_statuses: {},
      persistence: {
        schema_version: 1,
        stores_layout_metadata: true,
        stores_terminal_metadata: true,
        stores_live_process_state: false,
      },
      config: {} as AppStateSnapshot["config"],
    },
  });
}

function renderOverlay() {
  return render(
    <TooltipProvider>
      <BrowserPeekOverlay />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  mocks.guiChrome = true;
  mocks.dockBrowserInRightPanel.mockReset().mockResolvedValue(undefined);
  mocks.toastError.mockClear();
  useUIStore.setState({ rightPanelTabs: {}, rightPanelPanes: {} });
  useBrowserPeekStore.setState({ openWorkspaceId: null, pluginPeek: null, size: DEFAULT_PEEK_SIZE });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useAppStore.setState({ appState: null });
});

describe("BrowserPeekOverlay", () => {
  it("opens one phone sheet with a single dismiss action and no resize handle", async () => {
    mockMobileLayout();
    setAppState([makeSession()]);
    useBrowserPeekStore.getState().open("ws-1");
    renderOverlay();
    const sheet = screen.getByRole("dialog");
    expect(sheet).toHaveAccessibleName("Background browser preview");
    expect(sheet.querySelector("[data-peek-resize]")).toBeNull();
    expect(sheet).toHaveTextContent("example.com/dashboard");
    expect(screen.getByRole("button", { name: "Open in workspace tools" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    expect(useBrowserPeekStore.getState().isOpen("ws-1")).toBe(false);
  });

  it.each([
    ["the peek isn't open", { open: false, guiChrome: true, sessions: true }],
    ["GUI chrome doesn't apply, even if opened", { open: true, guiChrome: false, sessions: true }],
    ["there is no live background session", { open: true, guiChrome: true, sessions: false }],
  ])("renders nothing when %s", (_label, { open, guiChrome, sessions }) => {
    mocks.guiChrome = guiChrome;
    setAppState(sessions ? [makeSession()] : []);
    if (open) useBrowserPeekStore.getState().open("ws-1");
    const { container } = renderOverlay();
    expect(container).toBeEmptyDOMElement();
  });

  it("renders the panel at the stored size with the session URL and stream when open with a live background session", () => {
    useBrowserPeekStore.setState({ size: { width: 500, height: 320 } });
    setAppState([makeSession()]);
    useBrowserPeekStore.getState().open("ws-1");
    renderOverlay();
    const dialog = screen.getByRole("dialog");
    expect(dialog.style.getPropertyValue("--peek-w")).toBe("500px");
    expect(dialog.style.getPropertyValue("--peek-h")).toBe("320px");
    expect(screen.getByText("https://example.com/dashboard")).toBeInTheDocument();
    const stub = screen.getByTestId("browser-pane-stub");
    expect(stub.dataset.browserId).toBe("ws-abc123");
    expect(stub.dataset.workspaceId).toBe("ws-1");
    expect(stub.dataset.hideToolbar).toBe("true");
  });

  it("closes on the close button", async () => {
    setAppState([makeSession()]);
    useBrowserPeekStore.getState().open("ws-1");
    renderOverlay();
    await userEvent.click(screen.getByRole("button", { name: "Close preview" }));
    expect(useBrowserPeekStore.getState().isOpen("ws-1")).toBe(false);
  });

  it("closes on Escape", () => {
    setAppState([makeSession()]);
    useBrowserPeekStore.getState().open("ws-1");
    renderOverlay();
    const notCancelled = fireEvent.keyDown(window, { key: "Escape" });
    expect(useBrowserPeekStore.getState().isOpen("ws-1")).toBe(false);
    // Claimed, so the chat composer's Escape-to-stop leaves the run alone.
    expect(notCancelled).toBe(false);
  });

  // Promote docks the session into the right-panel deck rather than
  // splitting a pane: the deck is the browser's one persistent home, so the
  // peek graduates into it instead of creating a second place to live.
  it("promotes into the right-panel deck and closes the peek", async () => {
    setAppState([makeSession()]);
    useBrowserPeekStore.getState().open("ws-1");
    renderOverlay();
    await userEvent.click(
      screen.getByRole("button", { name: "Open in side panel" }),
    );
    expect(mocks.dockBrowserInRightPanel).toHaveBeenCalledWith("ws-1");
    expect(useUIStore.getState().getRightPanelTab("ws-1")).toBe("browser");
    await vi.waitFor(() => {
      expect(useBrowserPeekStore.getState().isOpen("ws-1")).toBe(false);
    });
  });

  // A session the user can already see in the deck is not a "background"
  // session — offering to reveal it would be offering a second copy.
  it("does not render for a session docked in the right panel", () => {
    setAppState([makeSession({ right_panel_docked: true })]);
    useBrowserPeekStore.getState().open("ws-1");
    renderOverlay();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("closes the peek when the active workspace changes (no unprompted re-open on return)", () => {
    setAppState([makeSession()]);
    useBrowserPeekStore.getState().open("ws-1");
    renderOverlay();
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // Switch A → B: the overlay's effect must clear the stale open state.
    act(() => {
      setAppState([makeSession()], { workspace_id: "ws-2" });
    });
    expect(useBrowserPeekStore.getState().openWorkspaceId).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();

    // Back to A: the peek must stay closed until explicitly re-opened.
    act(() => {
      setAppState([makeSession()]);
    });
    expect(useBrowserPeekStore.getState().isOpen("ws-1")).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the panel mounted while it animates out, then removes it", async () => {
    setAppState([makeSession()]);
    useBrowserPeekStore.getState().open("ws-1");
    renderOverlay();
    act(() => useBrowserPeekStore.getState().close("ws-1"));
    expect(screen.getByRole("dialog")).toHaveAttribute("data-state", "closed");
    await vi.waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("drives the status dot from the stream status", () => {
    setAppState([makeSession()]);
    useBrowserPeekStore.getState().open("ws-1");
    renderOverlay();
    expect(screen.getByRole("img", { name: "Connecting" })).toBeInTheDocument();
    act(() => mocks.onStatusChange?.("live"));
    expect(screen.getByRole("img", { name: "Live" })).toBeInTheDocument();
    act(() => mocks.onStatusChange?.("error"));
    expect(screen.getByRole("img", { name: "Disconnected" })).toBeInTheDocument();
  });

  it("docks bottom-right and grows up and left from its top-left handle", () => {
    const original = { width: window.innerWidth, height: window.innerHeight };
    Object.defineProperty(window, "innerWidth", { value: 1920, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 1080, configurable: true });
    try {
      setAppState([makeSession()]);
      useBrowserPeekStore.getState().open("ws-1");
      const { container } = renderOverlay();
      const dialog = screen.getByRole("dialog");
      // Clear of the Workspace details card pinned top-right.
      expect(dialog).toHaveClass("right-3.5");
      expect(dialog).not.toHaveClass("top-3.5");
      expect(dialog.style.bottom).toBe("14px");

      const handle = container.querySelector<HTMLElement>("[data-peek-resize]")!;
      expect(handle).toHaveClass("left-0", "top-0");
      fireEvent.pointerDown(handle, { button: 0, clientX: 1000, clientY: 700 });
      fireEvent.pointerMove(handle, { clientX: 940, clientY: 660 });
      fireEvent.pointerUp(handle);
      expect(useBrowserPeekStore.getState().size).toEqual({ width: 500, height: 340 });
    } finally {
      Object.defineProperty(window, "innerWidth", { value: original.width, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: original.height, configurable: true });
    }
  });

  it("lifts above a composer that mounts while it is open", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-composer-dock")) return new DOMRect(1000, 980, 484, 86);
      if (this.querySelector(":scope > [role=dialog]")) return new DOMRect(0, 0, 1920, 1080);
      return new DOMRect(0, 0, 0, 0);
    });
    setAppState([makeSession()]);
    useBrowserPeekStore.getState().open("ws-1");
    renderOverlay();
    const dialog = screen.getByRole("dialog");
    expect(dialog.style.bottom).toBe("14px");

    // A tab switch mounts the chat's composer under the peek's corner.
    const dock = document.createElement("div");
    dock.setAttribute("data-composer-dock", "");
    await act(async () => {
      dialog.parentElement!.appendChild(dock);
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    expect(dialog.style.bottom).toBe("112px");

    await act(async () => {
      dock.remove();
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    expect(dialog.style.bottom).toBe("14px");
  });

  it("shrinks to the 60% cap when the window gets smaller", () => {
    const original = { width: window.innerWidth, height: window.innerHeight };
    const setWindow = (width: number, height: number) => {
      Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
    };
    try {
      setWindow(1400, 1000);
      useBrowserPeekStore.setState({ size: { width: 600, height: 400 } });
      setAppState([makeSession()]);
      useBrowserPeekStore.getState().open("ws-1");
      renderOverlay();
      const dialog = screen.getByRole("dialog");
      expect(dialog.style.getPropertyValue("--peek-w")).toBe("600px");

      act(() => {
        setWindow(800, 600);
        window.dispatchEvent(new Event("resize"));
      });
      expect(dialog.style.getPropertyValue("--peek-w")).toBe("480px");
      expect(dialog.style.getPropertyValue("--peek-h")).toBe("360px");
    } finally {
      setWindow(original.width, original.height);
    }
  });

  it("says so when promoting to the side panel fails, and stays open", async () => {
    mocks.dockBrowserInRightPanel.mockRejectedValueOnce("dock failed");
    setAppState([makeSession()]);
    useBrowserPeekStore.getState().open("ws-1");
    renderOverlay();
    await userEvent.click(
      screen.getByRole("button", { name: "Open in side panel" }),
    );
    await vi.waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Couldn't open the browser in the side panel",
        { description: "dock failed" },
      );
    });
    expect(useBrowserPeekStore.getState().isOpen("ws-1")).toBe(true);
  });
});

describe("peekBottomOffset", () => {
  const container = { top: 40, right: 1920, bottom: 1080 };
  const size = { width: 440, height: 300 };

  it("sits in the corner when no composer is under it", () => {
    expect(peekBottomOffset(container, [{ left: 700, right: 1400, top: 980 }], size)).toBe(14);
  });

  it("lifts above a composer it would cover", () => {
    expect(peekBottomOffset(container, [{ left: 1000, right: 1484, top: 980 }], size)).toBe(112);
  });

  it("stays in the corner when lifting would push it out of its container", () => {
    expect(peekBottomOffset(container, [{ left: 1000, right: 1484, top: 300 }], size)).toBe(14);
  });
});
