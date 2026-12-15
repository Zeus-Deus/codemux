/// <reference types="@testing-library/jest-dom/vitest" />
import { mockMobileLayout } from "@/components/mobile/test-layout";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { useAppStore } from "@/stores/app-store";
import type { AppStateSnapshot } from "@/tauri/types";

const mocks = vi.hoisted(() => ({
  agentBrowserRun: vi.fn(),
  agentBrowserPendingConfirmation: vi.fn(),
  openUrl: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/tauri/commands", () => ({
  agentBrowserRun: (...a: unknown[]) => mocks.agentBrowserRun(...a),
  agentBrowserPendingConfirmation: (...a: unknown[]) => mocks.agentBrowserPendingConfirmation(...a),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: (...a: unknown[]) => mocks.openUrl(...a),
}));

import { BrowserToolbar } from "./BrowserToolbar";

function renderToolbar(props: Partial<Parameters<typeof BrowserToolbar>[0]> = {}) {
  const onUrlChange = vi.fn();
  render(
    <BrowserToolbar
      browserId="browser-1"
      sessionId="ws-abc"
      currentUrl="about:blank"
      onUrlChange={onUrlChange}
      loading={false}
      inspectorActive={false}
      onInspectorToggle={() => {}}
      {...props}
    />,
  );
  return { onUrlChange, input: screen.getByLabelText("Address") };
}

beforeEach(() => {
  mocks.agentBrowserRun.mockReset().mockResolvedValue(null);
  mocks.agentBrowserPendingConfirmation.mockReset().mockResolvedValue(null);
  mocks.openUrl.mockClear();
  useAppStore.setState({ appState: null });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("phone browser toolbar", () => {
  beforeEach(mockMobileLayout);

  it("lets the user cancel an address edit and dismisses the keyboard on Go", async () => {
    const { input } = renderToolbar({ currentUrl: "https://example.test" });
    expect(input).toHaveAttribute("inputmode", "url");
    expect(input).toHaveAttribute("enterkeyhint", "go");
    await userEvent.type(input, "page");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(input).toHaveValue("https://example.test");
    expect(input).not.toHaveFocus();
    expect(mocks.agentBrowserRun).not.toHaveBeenCalled();
    await userEvent.clear(input);
    await userEvent.type(input, "localhost:1420{Enter}");
    expect(input).not.toHaveFocus();
    expect(mocks.agentBrowserRun).toHaveBeenCalledWith("ws-abc", "open", { url: "http://localhost:1420" });
  });

  it("keeps forward, refresh and inspector accessible through More", async () => {
    renderToolbar();
    await userEvent.click(screen.getByRole("button", { name: "More browser actions" }));
    expect(screen.getByRole("menuitem", { name: "Forward" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Inspect element" })).toBeVisible();
    await userEvent.click(screen.getByRole("menuitem", { name: "Refresh" }));
    expect(mocks.agentBrowserRun).toHaveBeenCalledWith("ws-abc", "reload", {});
  });

  it("forwards committed text, deletion and Return without retaining a copy", async () => {
    const send = vi.fn();
    renderToolbar({ onPageKey: send });
    await userEvent.click(screen.getByRole("button", { name: "Type on browser page" }));
    const field = screen.getByLabelText("Browser page keyboard");
    expect(field).toHaveFocus();
    fireEvent.compositionStart(field);
    fireEvent.input(field, { target: { value: "か" }, isComposing: true });
    expect(send).not.toHaveBeenCalled();
    fireEvent.compositionEnd(field, { data: "か" });
    fireEvent.input(field, { target: { value: "" }, inputType: "deleteContentBackward" });
    await userEvent.keyboard("a{Backspace}{Enter}");
    expect(send.mock.calls.map(([key]) => key)).toEqual(["か", "Backspace", "a", "Backspace", "Enter"]);
    expect(field).toHaveValue("\u200b");
    await userEvent.click(screen.getByRole("button", { name: "Hide browser keyboard" }));
    expect(field).not.toHaveFocus();
    expect(mocks.agentBrowserRun).not.toHaveBeenCalled();
  });
});

describe("BrowserToolbar", () => {
  it("surfaces a pending navigation without claiming the page opened", async () => {
    const onPendingConfirmation = vi.fn();
    const pending = { id: "c_123", description: "navigation: example.com", expires_at_ms: Date.now() + 60_000 };
    mocks.agentBrowserPendingConfirmation.mockResolvedValue(pending);
    const { input, onUrlChange } = renderToolbar({ onPendingConfirmation });

    await userEvent.clear(input);
    await userEvent.type(input, "example.com{Enter}");
    await vi.waitFor(() => expect(onPendingConfirmation).toHaveBeenCalledWith("ws-abc", pending));
    expect(onUrlChange).not.toHaveBeenCalled();
  });

  it("opens a local dev server over http", async () => {
    const { input, onUrlChange } = renderToolbar();
    await userEvent.clear(input);
    await userEvent.type(input, "localhost:5173{Enter}");
    expect(mocks.agentBrowserRun).toHaveBeenCalledWith("ws-abc", "open", { url: "http://localhost:5173" });
    await vi.waitFor(() => expect(onUrlChange).toHaveBeenCalledWith("http://localhost:5173"));
  });

  it("shows a failed navigation inline and clears it on the next keystroke", async () => {
    mocks.agentBrowserRun.mockRejectedValueOnce("net::ERR_CONNECTION_REFUSED");
    const { input, onUrlChange } = renderToolbar();
    await userEvent.clear(input);
    await userEvent.type(input, "localhost:9999{Enter}");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't open http://localhost:9999: net::ERR_CONNECTION_REFUSED");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(onUrlChange).not.toHaveBeenCalled();
    // The typed address survives so it can be corrected.
    expect(input).toHaveValue("localhost:9999");

    await userEvent.type(input, "0");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(input).not.toHaveAttribute("aria-invalid");
  });

  it("offers Stop while a navigation is in flight", async () => {
    mocks.agentBrowserRun.mockImplementation((_id: string, action: string) =>
      action === "open" ? new Promise(() => {}) : Promise.resolve(null),
    );
    const { input, onUrlChange } = renderToolbar();
    await userEvent.clear(input);
    await userEvent.type(input, "example.com{Enter}");

    await userEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect(mocks.agentBrowserRun).toHaveBeenCalledWith("ws-abc", "eval", { script: "window.stop()" });
    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
    expect(onUrlChange).not.toHaveBeenCalled();
  });

  it("follows the page when the open lands after Stop", async () => {
    let finishOpen: (v: unknown) => void = () => {};
    mocks.agentBrowserRun.mockImplementation((_id: string, action: string) =>
      action === "open" ? new Promise((resolve) => (finishOpen = resolve)) : Promise.resolve(null),
    );
    const { input, onUrlChange } = renderToolbar();
    await userEvent.clear(input);
    await userEvent.type(input, "example.com{Enter}");
    await userEvent.click(await screen.findByRole("button", { name: "Stop" }));

    // The daemon ran the open to completion before window.stop().
    finishOpen(null);
    await vi.waitFor(() => expect(onUrlChange).toHaveBeenCalledWith("https://example.com"));
    expect(input).toHaveValue("https://example.com");
  });

  it("does not report an open aborted by Stop as a failure", async () => {
    let failOpen: (e: unknown) => void = () => {};
    mocks.agentBrowserRun.mockImplementation((_id: string, action: string) =>
      action === "open" ? new Promise((_r, reject) => (failOpen = reject)) : Promise.resolve(null),
    );
    const { input } = renderToolbar();
    await userEvent.clear(input);
    await userEvent.type(input, "example.com{Enter}");
    await userEvent.click(await screen.findByRole("button", { name: "Stop" }));

    failOpen("net::ERR_ABORTED");
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers Open in system browser on the desktop only", async () => {
    renderToolbar({ currentUrl: "http://localhost:5173" });
    await userEvent.click(screen.getByRole("button", { name: "More browser actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Open in system browser" }));
    expect(mocks.openUrl).toHaveBeenCalledWith("http://localhost:5173");
    cleanup();

    // On a remote viewer, localhost is the viewer's machine, not the
    // desktop's, and there is no viewport to set either: no overflow.
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ = true;
    try {
      renderToolbar({ currentUrl: "http://localhost:5173" });
      expect(screen.queryByRole("button", { name: "More browser actions" })).toBeNull();
    } finally {
      delete (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__;
    }
  });

  it("does not offer a reload while the stream is still connecting", () => {
    renderToolbar({ loading: true });
    expect(screen.getByRole("button", { name: "Connecting" })).toBeDisabled();
  });

  it("suggests the active workspace's detected ports", () => {
    useAppStore.setState({
      appState: {
        active_workspace_id: "ws-1",
        workspaces: [],
        detected_ports: [
          { port: 5173, pid: 1, process_name: "vite", workspace_id: "ws-1", label: null, source: null },
          { port: 5432, pid: 2, process_name: "postgres", workspace_id: null, label: null, source: null },
        ],
      } as unknown as AppStateSnapshot,
    });
    const { input } = renderToolbar();
    const listId = input.getAttribute("list");
    expect(listId).toBeTruthy();
    const options = Array.from(document.getElementById(listId!)!.querySelectorAll("option"));
    expect(options.map((o) => o.value)).toEqual(["http://localhost:5173"]);
  });
});
