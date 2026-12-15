import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const activateWorkspaceInteraction = vi.fn();
const activatePane = vi.fn();
const { toastInfo, toastError } = vi.hoisted(() => ({
  toastInfo: vi.fn(),
  toastError: vi.fn(),
}));
let workspaces: { workspace_id: string }[] = [];

vi.mock("@/lib/perf/instrumented-activate", () => ({
  activateWorkspaceInteraction: (id: string) => activateWorkspaceInteraction(id),
}));
vi.mock("@/tauri/commands", () => ({
  activatePane: (id: string) => activatePane(id),
  undockBrowserFromRightPanel: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/toast", () => ({
  toast: { info: toastInfo, error: toastError },
}));
vi.mock("@/stores/app-store", () => ({
  useAppStore: { getState: () => ({ appState: { workspaces } }) },
}));

import { canFollowNotification, openNotificationTarget } from "./open-notification-target";
import { useEditorStore } from "@/stores/editor-store";
import { setReviewDraft, clearReviewDraft } from "@/components/workspace/review/pr-drafts";
import { useMobileNavigationStore } from "@/stores/mobile-navigation-store";
import { useUIStore } from "@/stores/ui-store";

describe("openNotificationTarget", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    activateWorkspaceInteraction.mockResolvedValue(undefined);
    activatePane.mockResolvedValue(undefined);
    workspaces = [{ workspace_id: "ws-1" }];
    useMobileNavigationStore.setState({ home: true, sheet: null });
    useUIStore.setState({
      rightPanelTabs: {}, showSettings: false, showContentSearch: false,
      showCommandPalette: false, showFileSearch: false, addProjectSheet: null,
    });
  });
  afterEach(() => {
    delete document.documentElement.dataset.mobile;
    useEditorStore.setState({ tabs: {} });
    clearReviewDraft("ws-1:42");
    vi.restoreAllMocks();
  });

  it("opens the workspace, then the agent's pane", async () => {
    expect(
      await openNotificationTarget({ workspace_id: "ws-1", pane_id: "pane-7" }),
    ).toBe(true);

    expect(activateWorkspaceInteraction).toHaveBeenCalledWith("ws-1");
    expect(activatePane).toHaveBeenCalledWith("pane-7");
    expect(activateWorkspaceInteraction.mock.invocationCallOrder[0]).toBeLessThan(
      activatePane.mock.invocationCallOrder[0],
    );
    expect(useMobileNavigationStore.getState().home).toBe(false);
  });

  it("says so instead of switching when the workspace has closed", async () => {
    workspaces = [];
    expect(
      await openNotificationTarget({ workspace_id: "ws-1", pane_id: "pane-7" }),
    ).toBe(false);

    expect(activateWorkspaceInteraction).not.toHaveBeenCalled();
    expect(toastInfo).toHaveBeenCalledWith("This workspace is no longer open.");
  });

  it("reveals the requested chat through phone navigation and overlays", async () => {
    document.documentElement.dataset.mobile = "true";
    useMobileNavigationStore.setState({ sheet: "tools" });
    useUIStore.setState({
      rightPanelTabs: { "ws-1": "files", other: "changes" },
      showSettings: true, showContentSearch: true, showCommandPalette: true,
    });
    await openNotificationTarget({ workspace_id: "ws-1", pane_id: "pane-7" });
    expect(useUIStore.getState()).toMatchObject({
      rightPanelTabs: { "ws-1": null, other: "changes" },
      showSettings: false, showContentSearch: false, showCommandPalette: false,
    });
    expect(useMobileNavigationStore.getState()).toMatchObject({ home: false, sheet: null });
  });

  it("leaves desktop panels intact", async () => {
    useUIStore.setState({ rightPanelTabs: { "ws-1": "files" }, showSettings: true });
    await openNotificationTarget({ workspace_id: "ws-1", pane_id: "pane-7" });
    expect(useUIStore.getState()).toMatchObject({
      rightPanelTabs: { "ws-1": "files" }, showSettings: true,
    });
  });

  it("does not navigate away from an unsaved phone form without consent", async () => {
    document.documentElement.dataset.mobile = "true";
    const form = document.createElement("form");
    form.dataset.mobileUnsaved = "true";
    document.body.append(form);
    try {
      vi.spyOn(window, "confirm").mockReturnValue(false);
      expect(await openNotificationTarget({ workspace_id: "ws-1", pane_id: "pane-7" })).toBe(false);
      expect(activateWorkspaceInteraction).not.toHaveBeenCalled();
      expect(activatePane).not.toHaveBeenCalled();
      expect(form.isConnected).toBe(true);
    } finally {
      form.remove();
    }
  });

  it("reports a failed switch", async () => {
    activateWorkspaceInteraction.mockRejectedValue(new Error("boom"));
    expect(
      await openNotificationTarget({ workspace_id: "ws-1", pane_id: "pane-7" }),
    ).toBe(false);

    expect(activatePane).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith("Could not open the agent", {
      description: "Error: boom",
    });
  });

  it("protects hidden file edits and review drafts only when a desktop switch would drop them", () => {
    document.documentElement.dataset.mobile = "true";
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const switchDevice = () => canFollowNotification({ switchDesktop: true });
    expect(switchDevice()).toBe(true);
    useEditorStore.getState().setDirty("file", true);
    expect(canFollowNotification()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(switchDevice()).toBe(false);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Switch desktops"));
    useEditorStore.getState().setDirty("file", false);
    expect(switchDevice()).toBe(true);
    setReviewDraft("ws-1:42", "One more comment");
    expect(canFollowNotification()).toBe(true);
    expect(switchDevice()).toBe(false);
    confirm.mockReturnValueOnce(true);
    expect(switchDevice()).toBe(true);
  });
});
