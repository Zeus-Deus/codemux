import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "@/stores/app-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useMobileNavigationStore } from "@/stores/mobile-navigation-store";
import { useUIStore } from "@/stores/ui-store";
import { useMobileBack } from "./mobile-back";

vi.mock("@/components/remote/is-remote-client", () => ({ isRemoteClient: () => true }));

const nav = useMobileNavigationStore.getState;
const ui = useUIStore.getState;
const frame = () => vi.advanceTimersToNextFrame();
const marker = (depth: number) => depth
  ? { origin: "app", codemuxPage: performance.timeOrigin, codemuxDepth: depth }
  : { origin: "app" };

function pop(depth: number) {
  history.replaceState(marker(depth), "");
  window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
  frame();
}

beforeEach(() => {
  vi.useFakeTimers();
  history.replaceState(marker(0), "");
  vi.spyOn(history, "pushState").mockImplementation((state) => history.replaceState(state, ""));
  vi.spyOn(history, "go").mockImplementation(() => {});
  useMobileNavigationStore.setState({ home: true, sheet: null });
  useUIStore.setState({
    rightPanelTabs: {}, rightPanelPanes: {}, rightPanelLastTabs: {},
    showSettings: false, showAutomations: false, showDevices: false,
  });
  useChatDraftStore.setState({ activeDraftId: null });
  useAppStore.setState({
    appState: null,
    remoteActiveWorkspaceId: "ws-1",
    pendingActiveWorkspaceId: null,
  });
});

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  history.replaceState(null, "");
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("phone history", () => {
  it("recovers if the browser throttles a push or silently drops a Back traversal", () => {
    renderHook(() => useMobileBack(true));
    vi.mocked(history.pushState).mockImplementationOnce(() => {
      throw new DOMException("Too many history entries", "SecurityError");
    });
    nav().setHome(false);
    frame();
    expect(nav().home).toBe(false);
    expect(history.state).toEqual(marker(0));
    ui().setShowDevices(true);
    frame();
    expect(history.state).toEqual(marker(2));
    ui().closeUtilityPages();
    frame();
    expect(history.go).toHaveBeenCalledWith(-1);
    vi.advanceTimersByTime(1500);
    expect(history.go).toHaveBeenCalledOnce();
    ui().setRightPanelTab("ws-1", "diff");
    frame();
    expect(history.state).toEqual(marker(3));
    pop(2);
    expect(ui().getRightPanelTab("ws-1")).toBe("changes");
  });

  it("goes from a document through Files and chat to the list, and back without storing paths", () => {
    renderHook(() => useMobileBack(true));
    nav().setHome(false);
    ui().setRightPanelTab("ws-1", "doc:/work/report.md");
    frame();
    expect(history.state).toEqual(marker(3));
    pop(2);
    expect(ui().getRightPanelTab("ws-1")).toBe("files");
    pop(1);
    expect(ui().getRightPanelTab("ws-1")).toBeNull();
    pop(0);
    expect(nav().home).toBe(true);
    pop(3);
    expect(nav().home).toBe(false);
    expect(ui().getRightPanelTab("ws-1")).toBe("doc:/work/report.md");
    pop(0);
    expect(nav().home).toBe(true);
    expect(ui().getRightPanelTab("ws-1")).toBeNull();
    expect(history.go).not.toHaveBeenCalled();
    expect(history.pushState).toHaveBeenCalledTimes(3);
  });

  it("consumes an in-app close once, then reconciles a new page opened during the traversal", () => {
    renderHook(() => useMobileBack(true));
    nav().setHome(false);
    ui().setRightPanelTab("ws-1", "diff");
    frame();
    ui().setRightPanelTab("ws-1", null);
    frame();
    expect(history.go).toHaveBeenCalledWith(-2);
    ui().setShowSettings(true, "general");
    frame();
    expect(history.pushState).toHaveBeenCalledTimes(3);
    pop(1);
    expect(nav().home).toBe(false);
    expect(ui().showSettings).toBe(true);
    expect(history.state).toEqual(marker(2));
    ui().setShowSettings(true, "usage");
    frame();
    pop(1);
    expect(ui().showSettings).toBe(false);
    pop(2);
    expect(ui().settingsSection).toBe("usage");
  });

  it("respects a utility page's unsaved-edit veto and leaves the next Back usable", () => {
    const header = document.createElement("header");
    header.dataset.mobilePageHeader = "";
    const back = document.createElement("button");
    const veto = vi.fn();
    back.onclick = veto;
    header.append(back);
    document.body.append(header);
    renderHook(() => useMobileBack(true));
    ui().setShowAutomations(true);
    frame();
    pop(0);
    expect(veto).toHaveBeenCalledOnce();
    expect(ui().showAutomations).toBe(true);
    expect(history.state).toEqual(marker(1));
    back.onclick = () => ui().closeUtilityPages();
    pop(0);
    expect(ui().showAutomations).toBe(false);
    expect(history.state).toEqual(marker(0));
  });

  it("dismisses a portal before the underlying screen and never replays it on Forward", async () => {
    renderHook(() => useMobileBack(true));
    ui().setShowDevices(true);
    frame();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.dataset.state = "open";
    document.body.append(dialog);
    await Promise.resolve();
    frame();
    expect(history.state).toEqual(marker(2));
    const onEscape = vi.fn((e: KeyboardEvent) => {
      if (e.key === "Escape") dialog.remove();
    });
    document.addEventListener("keydown", onEscape, { once: true });
    pop(1);
    expect(onEscape).toHaveBeenCalledOnce();
    expect(ui().showDevices).toBe(true);
    pop(2);
    expect(history.go).toHaveBeenCalledWith(-1);
    expect(dialog.isConnected).toBe(false);
  });

  it("does not restore a dismissed tool or a conversation that no longer exists", () => {
    renderHook(() => useMobileBack(true));
    nav().setHome(false);
    ui().setRightPanelTab("ws-1", "tasks");
    frame();
    pop(1);
    ui().closeRightPanelPane("ws-1", "tasks");
    pop(2);
    expect(ui().getRightPanelTab("ws-1")).toBeNull();
    pop(1);
    useAppStore.setState({ remoteActiveWorkspaceId: null });
    expect(nav().home).toBe(true);
    frame();
    pop(0);
    pop(1);
    expect(nav().home).toBe(true);
  });

  it("tracks a draft even without a workspace and does not change desktop navigation", () => {
    const hook = renderHook((mobile) => useMobileBack(mobile), { initialProps: false });
    ui().setShowDevices(true);
    frame();
    expect(history.pushState).not.toHaveBeenCalled();
    ui().closeUtilityPages();
    hook.rerender(true);
    const draft = useChatDraftStore.getState().getOrCreateHomeDraft({ lockedToHome: true });
    useChatDraftStore.getState().setActiveDraft(draft.draftId);
    useAppStore.setState({ remoteActiveWorkspaceId: null });
    frame();
    expect(nav().home).toBe(false);
    pop(0);
    expect(nav().home).toBe(true);
    expect(useChatDraftStore.getState().activeDraftId).toBe(draft.draftId);
    hook.unmount();
    nav().setHome(false);
    frame();
    expect(history.pushState).toHaveBeenCalledOnce();
  });
});
