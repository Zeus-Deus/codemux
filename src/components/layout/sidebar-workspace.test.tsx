/// <reference types="@testing-library/jest-dom/vitest" />
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, cleanup } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { WorkspaceSnapshot } from "@/tauri/types";

const mockOpenUrl = vi.fn().mockResolvedValue(undefined);
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: (...args: unknown[]) => mockOpenUrl(...args),
}));

// Mock Tauri commands
vi.mock("@/tauri/commands", () => ({
  activateWorkspace: vi.fn().mockResolvedValue(undefined),
  archiveWorkspace: vi.fn().mockResolvedValue("archive-1"),
  unarchiveWorkspace: vi.fn().mockResolvedValue("ws-1"),
  checkoutDefaultBranchInWorkspace: vi.fn().mockResolvedValue("main"),
  closeWorkspace: vi.fn().mockResolvedValue(undefined),
  closeWorkspaceWithWorktree: vi.fn().mockResolvedValue(undefined),
  renameWorkspace: vi.fn().mockResolvedValue(undefined),
  setWorkspaceMuted: vi.fn().mockResolvedValue(undefined),
  detectEditors: vi.fn().mockResolvedValue([]),
  getDefaultBranch: vi.fn().mockResolvedValue("main"),
  openInEditor: vi.fn().mockResolvedValue(undefined),
  runWorkspaceSetup: vi.fn().mockResolvedValue(undefined),
  dbGetUiState: vi.fn().mockResolvedValue(null),
  dbSetUiState: vi.fn().mockResolvedValue(undefined),
  revealInFileManager: vi.fn().mockResolvedValue(undefined),
  createEmptyWorkspace: vi.fn().mockResolvedValue("ws-new"),
  agentChatCreatePane: vi.fn().mockResolvedValue("pane-new"),
  getGithubIssue: vi.fn().mockResolvedValue({
    number: 92, title: "Test", state: "Open", labels: [], assignees: [],
    url: "https://github.com/u/r/issues/92", body: null,
  }),
  // Cloud-push step 2 additions — same shape as the other mock in
  // sidebar-workspace-row.test.tsx.
  hostsList: vi.fn().mockResolvedValue([]),
  workspacePushToHost: vi
    .fn()
    .mockResolvedValue({ ok: true, message: "", remote_path: null, rsync_summary: null }),
  workspacePullBack: vi
    .fn()
    .mockResolvedValue({ ok: true, message: "", rsync_summary: null }),
}));

// `useDefaultBranch` uses a module-level cache; reset between suites so a
// mock return from a prior test doesn't leak in.
import { __resetDefaultBranchCacheForTests } from "./sidebar-workspace-row.test-utils";
import { useSidebarDensityStore } from "@/stores/sidebar-density-store";
import { useAppStore } from "@/stores/app-store";
beforeEach(() => {
  __resetDefaultBranchCacheForTests();
  // Row density is now derived from live agent + git state (the old
  // Clean/Branch/Detailed setting is gone). Reset the non-persisted density
  // store so seen/settled timestamps never leak between cases.
  useSidebarDensityStore.setState({
    statusSince: {},
    settledAt: {},
    lastSeenAt: {},
  });
});

// Flush pending microtasks + unmount before the next test so late-resolving
// `getDefaultBranch` promises finish their React update inside the jsdom
// lifetime instead of after teardown (which would log a spurious
// "window is not defined" from React's scheduler).
afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  cleanup();
});

// Mock stores
vi.mock("@/stores/ui-store", () => ({
  useUIStore: vi.fn((selector) => {
    const state = {
      showNewWorkspaceDialog: false,
    };
    return selector(state);
  }),
}));

vi.mock("@/stores/feature-flags", () => ({
  useFeatureFlags: vi.fn((selector) => {
    const state = {
      enableAgentChat: false,
      enableLazyWorkspaceCreation: false,
      loaded: true,
    };
    return selector(state);
  }),
}));

import { SidebarWorkspaceRow } from "./sidebar-workspace-row";
import { activateWorkspace } from "@/tauri/commands";
import { useChatDraftStore } from "@/stores/chat-draft-store";

function makeWorkspace(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  return {
    workspace_id: "ws-1",
    title: "Test Workspace",
    workspace_type: "standard",
    cwd: "/home/user/projects/myapp",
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
    active_surface_id: "",
    surfaces: [],
    ...overrides,
  };
}

function renderRow(overrides: Partial<WorkspaceSnapshot> = {}, isActive = false) {
  return render(
    <TooltipProvider>
      <SidebarWorkspaceRow workspace={makeWorkspace(overrides)} isActive={isActive} />
    </TooltipProvider>,
  );
}

const WORKTREE = "/home/user/.worktrees/feature";
const pr = (pr_state: string) => ({
  worktree_path: WORKTREE,
  pr_state,
  pr_number: 39,
  pr_url: "https://github.com/u/r/pull/39",
});

describe("SidebarWorkspaceRow", () => {
  // The leading icon names the checkout kind; on a worktree with a pull
  // request it turns into the PR-state icon, so the row carries the
  // open/merged/closed signal at its leading edge.
  it.each([
    ["primary checkout", { worktree_path: null }, "lucide-laptop"],
    ["worktree with no PR", { worktree_path: WORKTREE }, "lucide-git-branch"],
    ["open PR", pr("OPEN"), "lucide-git-pull-request"],
    ["merged PR", pr("MERGED"), "lucide-git-merge"],
    ["closed PR", pr("CLOSED"), "lucide-git-pull-request-closed"],
  ])("shows the leading icon for a %s", (_label, overrides, icon) => {
    const { container } = renderRow(overrides);
    expect(container.querySelector(`svg.${icon}`)).toBeInTheDocument();
    if ("pr_state" in overrides) {
      // The plain branch icon is replaced.
      expect(container.querySelector("svg.lucide-git-branch")).toBeNull();
    }
  });

  it("opens the PR URL when the leading PR icon is clicked (stops propagation, does not activate workspace)", () => {
    mockOpenUrl.mockClear();
    vi.mocked(activateWorkspace).mockClear();
    const { container } = renderRow(pr("OPEN"));
    // The only PR button is the leading icon; the "#39" duplicate in the
    // trailing slot is gone — the icon's tooltip already carries the number.
    const buttons = container.querySelectorAll("button[aria-label*='Open PR #39']");
    expect(buttons).toHaveLength(1);
    expect(container.textContent).not.toContain("#39");
    fireEvent.click(buttons[0]);
    expect(mockOpenUrl).toHaveBeenCalledWith("https://github.com/u/r/pull/39");
    // The icon click must NOT activate the workspace — that's reserved
    // for the rest of the row.
    expect(activateWorkspace).not.toHaveBeenCalled();
  });

  it("shows ahead/behind indicators only when counts > 0", () => {
    const { container } = renderRow();
    expect(container.textContent).not.toMatch(/[↑↓]\d/);
    cleanup();
    renderRow({ git_ahead: 3, git_behind: 1 });
    expect(screen.getByText("↑3")).toBeInTheDocument();
    expect(screen.getByText("↓1")).toBeInTheDocument();
  });

  it.each([false, true])("shows diff counts (active: %s)", (isActive) => {
    renderRow({ git_additions: 42, git_deletions: 7 }, isActive);
    expect(screen.getByText("+42")).toBeInTheDocument();
    expect(screen.getByText("−7")).toBeInTheDocument();
  });

  it("shows the linked issue number with a green dot for open and a muted dot for closed", () => {
    const { container } = renderRow();
    expect(container.textContent).not.toMatch(/#\d+/);
    cleanup();

    const open = renderRow({
      linked_issue: { number: 10, title: "Open issue", state: "Open", labels: [] },
    });
    expect(screen.getByText("#10")).toBeInTheDocument();
    expect(open.container.querySelector(".bg-success")).toBeInTheDocument();
    cleanup();

    const closed = renderRow({
      linked_issue: { number: 11, title: "Closed issue", state: "Closed", labels: [] },
    });
    expect(closed.container.querySelector(".bg-muted-foreground")).toBeInTheDocument();
  });

  describe("workspace-row click vs. active draft (Bug 2)", () => {
    beforeEach(() => {
      vi.mocked(activateWorkspace).mockClear();
      useChatDraftStore.setState({
        draftsById: {},
        activeHomeDraftId: null,
        projectDraftIdByPath: {},
        activeDraftId: null,
      });
    });

    it("clicking the row clears any active draft AND activates the workspace", () => {
      // Pre-seed an active draft so WorkspaceMain would otherwise
      // keep the draft surface on screen after activation.
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().setActiveDraft(draft.draftId);

      const { container } = renderRow({ workspace_id: "ws-target" });
      fireEvent.click(container.querySelector("[role='button']") as HTMLElement);

      expect(useChatDraftStore.getState().activeDraftId).toBeNull();
      expect(activateWorkspace).toHaveBeenCalledWith("ws-target");
    });

    // The row must go through the optimistic helper like every other
    // activation surface: without the pending id the selection only paints
    // once the backend snapshot lands, and a competing click through this row
    // would strand another row's pending id until its 5 s timeout.
    it("sets the optimistic pending id in the click's own task", () => {
      useAppStore.setState({ pendingActiveWorkspaceId: null });
      const { container } = renderRow({ workspace_id: "ws-optimistic" });

      fireEvent.click(container.querySelector("[role='button']") as HTMLElement);

      expect(useAppStore.getState().pendingActiveWorkspaceId).toBe("ws-optimistic");
      expect(activateWorkspace).toHaveBeenCalledWith("ws-optimistic");
    });
  });
});
