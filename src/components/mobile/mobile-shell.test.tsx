/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useAppStore } from "@/stores/app-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useUIStore } from "@/stores/ui-store";
import { useMobileNavigationStore } from "@/stores/mobile-navigation-store";
import { useSidebarInboxStore } from "@/stores/sidebar-inbox-store";
import { useSettingsStore } from "@/stores/settings-store";
import type { AppStateSnapshot, WorkspaceSnapshot } from "@/tauri/types";

vi.mock("@/tauri/commands", () => ({
  activateWorkspace: vi.fn().mockResolvedValue(undefined),
  dbGetUiState: vi.fn().mockResolvedValue(null),
  dbSetUiState: vi.fn().mockResolvedValue(undefined),
  undockBrowserFromRightPanel: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/components/layout/workspace-main", () => ({
  // An uncontrolled input makes an accidental remount observable: its value
  // belongs to this mounted conversation, not to a mocked persistent store.
  WorkspaceMain: () => <textarea aria-label="Conversation draft" />,
}));
vi.mock("./mobile-session-sheet", () => ({
  MobileSessionSheet: ({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) =>
    open ? <section role="dialog" aria-label="Sessions"><button onClick={() => onOpenChange(false)}>Close sessions</button></section> : null,
}));
vi.mock("./mobile-install", () => ({ MobileInstall: () => null }));
vi.mock("@/components/browser/BrowserPeekOverlay", () => ({ BrowserPeekOverlay: () => null }));
vi.mock("@/components/chat/WorkspaceStatusCluster", () => ({ WorkspaceStatusCluster: () => null }));

import { MobileShell } from "./mobile-shell";

const workspace = {
  workspace_id: "mobile-workspace",
  title: "Mobile polish",
  cwd: "/projects/demo",
  project_root: "/projects/demo",
  git_branch: "mobile-polish",
  git_changed_files: 0,
  tabs: [{ tab_id: "chat-1", title: "Agent chat", kind: "agent_chat", surface_id: "surface-1", browser_id: null, icon: null }],
  active_tab_id: "chat-1",
  surfaces: [],
} as unknown as WorkspaceSnapshot;

beforeEach(() => {
  // LegendList waits for a measured scrollport. jsdom reports 0 × 0.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("mobile-home")) return new DOMRect(0, 0, 358, 480);
    if (this.hasAttribute("data-index")) return new DOMRect(0, 0, 358, 70);
    return new DOMRect();
  });
  document.documentElement.dataset.mobile = "true";
  useAppStore.setState({
    appState: { active_workspace_id: workspace.workspace_id, workspaces: [workspace], pane_statuses: {} } as AppStateSnapshot,
    pendingActiveWorkspaceId: null,
    remoteActiveWorkspaceId: null,
  });
  useUIStore.setState({ rightPanelTabs: {}, rightPanelPanes: {}, renameWorkspaceId: null, showNewWorkspaceDialog: false });
  useChatDraftStore.setState({ activeDraftId: null, activeHomeDraftId: null, projectDraftIdByPath: {}, draftsById: {} });
  useMobileNavigationStore.setState({ home: false, sheet: null, filter: "all", search: "", scrollTop: 0 });
  useSettingsStore.setState({ settings: {}, loaded: true });
  useSidebarInboxStore.setState({ ...useSidebarInboxStore.getInitialState(), loaded: true, load: vi.fn().mockResolvedValue(undefined) });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
  delete document.documentElement.dataset.mobile;
});

describe("MobileShell conversation navigation", () => {
  it("closes workspace tools and requests Rename for the active workspace", () => {
    render(<MobileShell overlays={null} />);
    fireEvent.click(screen.getByRole("button", { name: "Workspace tools" }));
    fireEvent.click(screen.getByText("Workspace and app actions"));
    fireEvent.click(screen.getByRole("button", { name: "Rename workspace" }));
    expect(useMobileNavigationStore.getState().sheet).toBeNull();
    expect(useUIStore.getState().renameWorkspaceId).toBe(workspace.workspace_id);
  });

  it("can go straight to All tools after a previous tool was collapsed", () => {
    useUIStore.getState().setRightPanelTab(workspace.workspace_id, "changes");
    useUIStore.getState().collapseRightPanel(workspace.workspace_id);
    render(<MobileShell overlays={null} />);
    fireEvent.click(screen.getByRole("button", { name: "Workspace tools" }));
    fireEvent.click(screen.getByRole("button", { name: "All tools" }));
    expect(useUIStore.getState().getRightPanelTab(workspace.workspace_id)).toBe("empty");
    expect(useMobileNavigationStore.getState().sheet).toBeNull();
  });

  it("opens Files through Tools and returns to the same conversation draft", async () => {
    render(<MobileShell overlays={null} />);
    const composer = screen.getByRole("textbox", { name: "Conversation draft" });
    fireEvent.change(composer, { target: { value: "Keep this unsent prompt" } });

    fireEvent.click(screen.getByRole("button", { name: "Workspace tools" }));
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    expect(useUIStore.getState().rightPanelTabs[workspace.workspace_id]).toBe("files");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Workspace tools" })).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Back to conversation" }));
    expect(useUIStore.getState().rightPanelTabs[workspace.workspace_id]).toBeNull();
    expect(useMobileNavigationStore.getState().home).toBe(false);
    expect(screen.getByRole("textbox", { name: "Conversation draft" })).toBe(composer);
    expect(composer).toHaveValue("Keep this unsent prompt");
    expect(screen.getByRole("button", { name: "All workspaces" })).toBeInTheDocument();
  });

  it("reveals sessions from the title without a persistent tab strip or footer", () => {
    const { container } = render(<MobileShell overlays={null} />);
    const switcher = screen.getByRole("button", { name: "Switch session" });
    expect(switcher).toHaveTextContent("Mobile polish");
    expect(switcher).toHaveTextContent("Agent chat");
    expect(switcher).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
    expect(container.querySelector("footer")).toBeNull();
    expect(screen.queryByRole("button", { name: "Files" })).not.toBeInTheDocument();

    fireEvent.click(switcher);
    expect(screen.getByRole("dialog", { name: "Sessions" })).toBeInTheDocument();
    expect(switcher).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: "Close sessions" }));
    expect(screen.queryByRole("dialog", { name: "Sessions" })).not.toBeInTheDocument();
    expect(switcher).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps the mounted draft when visiting the workspace list and returning", async () => {
    render(<MobileShell overlays={null} />);
    const composer = screen.getByRole("textbox", { name: "Conversation draft" });
    fireEvent.change(composer, { target: { value: "Resume this later" } });
    fireEvent.click(screen.getByRole("button", { name: "All workspaces" }));
    expect(composer).not.toBeVisible();
    expect(composer.closest("[inert]")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Mobile polish.*demo/ }));
    await waitFor(() => expect(composer).toBeVisible());
    expect(screen.getByRole("textbox", { name: "Conversation draft" })).toBe(composer);
    expect(composer).toHaveValue("Resume this later");
  });

  it("lists a workspace with its status and a correctly pluralized file count", () => {
    useAppStore.setState({
      appState: {
        active_workspace_id: workspace.workspace_id,
        workspaces: [{ ...workspace, git_changed_files: 1 }],
        pane_statuses: {},
      } as AppStateSnapshot,
    });
    useMobileNavigationStore.setState({ home: true });
    render(<MobileShell overlays={null} />);
    const row = screen.getByRole("button", { name: /Mobile polish.*demo/ });
    expect(row).toHaveTextContent("demo · Ready · 1 file");
    expect(row).not.toHaveTextContent("files");
    act(() => useSettingsStore.setState({ settings: { "sidebar.show_git_stats": "false" } }));
    expect(screen.getByRole("button", { name: /Mobile polish.*demo/ })).not.toHaveTextContent("1 file");
  });

  it("wakes snoozed work on demand and when a timer expires while the list is hidden", async () => {
    const inbox = useSidebarInboxStore.getState();
    inbox.snooze(workspace.workspace_id, Date.now() + 60_000);
    useMobileNavigationStore.setState({ home: true });
    render(<MobileShell overlays={null} />);
    fireEvent.click(screen.getByRole("button", { name: "Settled" }));
    expect(screen.getByText("Snoozed")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Wake Mobile polish" }));
    expect(useSidebarInboxStore.getState().snoozed).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    fireEvent.click(screen.getByRole("button", { name: /Mobile polish.*demo/ }));
    act(() => inbox.snooze(workspace.workspace_id, Date.now() + 25));
    await waitFor(() => expect(useSidebarInboxStore.getState().snoozed).toEqual([]));
    expect(useMobileNavigationStore.getState().home).toBe(false);
  });

  it("waits for the saved inactivity preference and never parks pinned rows", () => {
    useMobileNavigationStore.setState({ home: true });
    const old = { ...workspace, last_active_at: Date.now() - 10 * 86_400_000 };
    useAppStore.setState({
      appState: {
        ...useAppStore.getState().appState!,
        workspaces: [old, { ...old, workspace_id: "pinned", title: "Keep", pinned_at: 20 }],
      },
    });
    useSettingsStore.setState({ loaded: false });
    render(<MobileShell overlays={null} />);
    expect(useSidebarInboxStore.getState().settled).toEqual([]);
    act(() => useSettingsStore.setState({ loaded: true, settings: { "sidebar.auto_settle_days": "off" } }));
    expect(useSidebarInboxStore.getState().settled).toEqual([]);
    act(() => useSettingsStore.setState({ settings: { "sidebar.auto_settle_days": "7" } }));
    expect(screen.getByRole("button", { name: "Unsettle Mobile polish" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Settle Keep" })).toBeNull();
    expect(useSidebarInboxStore.getState().settled.map((row) => row.id)).toEqual([workspace.workspace_id]);
  });

  it("restores unsent first prompts even if another new chat was opened", async () => {
    const store = useChatDraftStore.getState();
    const draft = store.getOrCreateProjectDraft("/projects/demo");
    store.updateDraftInput(draft.draftId, "Check the tablet layout on rotation");
    store.setActiveDraft(draft.draftId);
    useMobileNavigationStore.setState({ home: true });
    const { container } = render(<MobileShell overlays={null} />);
    const resume = () => screen.getByRole("button", { name: /Check the tablet layout.*Draft.*demo/ });
    fireEvent.click(resume());
    expect(useMobileNavigationStore.getState().home).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "All workspaces" }));
    fireEvent.click(screen.getByRole("button", { name: "New workspace" }));
    expect(useChatDraftStore.getState().activeDraftId).not.toBe(draft.draftId);
    fireEvent.click(screen.getByRole("button", { name: "All workspaces" }));
    // The empty second draft has no row.
    expect(container.querySelectorAll("article")).toHaveLength(2);
    fireEvent.click(resume());
    expect(useChatDraftStore.getState().activeDraftId).toBe(draft.draftId);
    expect(useChatDraftStore.getState().draftsById[draft.draftId].inputDraft).toBe("Check the tablet layout on rotation");
    fireEvent.click(screen.getByRole("button", { name: "All workspaces" }));
    fireEvent.click(screen.getByRole("button", { name: /^Discard draft Check/ }));
    fireEvent.click(screen.getByRole("button", { name: "Keep draft" }));
    expect(resume()).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /^Discard draft Check/ }));
    fireEvent.click(screen.getByRole("button", { name: "Discard draft" }));
    await waitFor(() => expect(useChatDraftStore.getState().draftsById[draft.draftId]).toBeUndefined());
    expect(screen.queryByText("Check the tablet layout on rotation")).toBeNull();
  });

  it("finds branch names and restores a windowed list at its old position", async () => {
    const workspaces = Array.from({ length: 270 }, (_, i) =>
      i === 4 ? workspace : { ...workspace, title: `Project ${i}`, git_branch: "main", workspace_id: `ws-${i}` },
    );
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(workspaces.length * 70);
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value(this: HTMLElement, options: ScrollToOptions) { this.scrollTop = options.top ?? 0; },
    });
    useAppStore.setState({
      appState: { active_workspace_id: workspace.workspace_id, workspaces, pane_statuses: {} } as AppStateSnapshot,
    });
    useMobileNavigationStore.setState({ home: true });
    useSidebarInboxStore.setState({ settled: workspaces.map((w) => ({ id: w.workspace_id, at: 1 })) });
    const { container } = render(<MobileShell overlays={null} />);
    expect(container.querySelectorAll("article").length).toBeLessThan(30);
    fireEvent.click(screen.getByRole("button", { name: "Settled" }));
    const search = screen.getByLabelText("Search workspaces");
    fireEvent.change(search, { target: { value: "MOBILE-POLISH" } });
    expect(container.querySelectorAll("article")).toHaveLength(1);
    expect(screen.getByRole("article")).toHaveAttribute("aria-setsize", "1");
    fireEvent.click(screen.getByRole("button", { name: "Clear Settled filter" }));
    expect(search).toHaveValue("MOBILE-POLISH");
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Working" }));
    fireEvent.click(screen.getByRole("button", { name: "Search all workspaces" }));
    expect(search).toHaveValue("MOBILE-POLISH");
    fireEvent.click(screen.getByRole("button", { name: "Settled" }));
    // Restore a list long enough to scroll with both search and filter set.
    fireEvent.change(search, { target: { value: "demo" } });
    screen.getByRole("main").scrollTop = 218;
    fireEvent.click(screen.getByRole("button", { name: /Mobile polish.*demo/ }));
    expect(useMobileNavigationStore.getState().scrollTop).toBe(218);
    fireEvent.click(screen.getByRole("button", { name: "All workspaces" }));
    await waitFor(() => expect(screen.getByRole("main").scrollTop).toBe(218));
    expect(screen.getByLabelText("Search workspaces")).toHaveValue("demo");
    expect(screen.getByRole("button", { name: "Settled" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByLabelText("Search workspaces")).toHaveFocus();
    expect(screen.getByLabelText("Search workspaces")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Working" }));
    expect(screen.getByRole("status")).toHaveTextContent("No agents working right now");
    fireEvent.click(screen.getByRole("button", { name: "Show all workspaces" }));
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
  });
});
