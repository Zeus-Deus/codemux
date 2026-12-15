/// <reference types="@testing-library/jest-dom/vitest" />
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  act,
  cleanup,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useUIStore } from "@/stores/ui-store";
import type {
  AppStateSnapshot,
  PaneStatus,
  PortInfoSnapshot,
  SurfaceSnapshot,
  WorkspaceSnapshot,
} from "@/tauri/types";

const mockOpenUrl = vi.fn().mockResolvedValue(undefined);
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: (...args: unknown[]) => mockOpenUrl(...args),
}));

let persistedSettled: string | null = null;

vi.mock("@/tauri/commands", () => ({
  activateWorkspace: vi.fn().mockResolvedValue(undefined),
  archiveWorkspace: vi.fn().mockResolvedValue("archive-1"),
  unarchiveWorkspace: vi.fn().mockResolvedValue("ws-1"),
  checkoutDefaultBranchInWorkspace: vi.fn().mockResolvedValue("main"),
  closeWorkspace: vi.fn().mockResolvedValue(undefined),
  closeWorkspaceWithWorktree: vi.fn().mockResolvedValue(undefined),
  renameWorkspace: vi.fn().mockResolvedValue(undefined),
  setWorkspaceMuted: vi.fn().mockResolvedValue(undefined),
  setWorkspacePinned: vi.fn().mockResolvedValue(undefined),
  detectEditors: vi.fn().mockResolvedValue([]),
  getDefaultBranch: vi.fn().mockResolvedValue("main"),
  openInEditor: vi.fn().mockResolvedValue(undefined),
  runWorkspaceSetup: vi.fn().mockResolvedValue(undefined),
  dbGetUiState: vi.fn((key: string) =>
    Promise.resolve(key === "sidebar.inbox.settled" ? persistedSettled : null),
  ),
  dbSetUiState: vi.fn().mockResolvedValue(undefined),
  createEmptyWorkspace: vi.fn().mockResolvedValue("ws-new"),
  agentChatCreatePane: vi.fn().mockResolvedValue("pane-new"),
  getGithubIssue: vi.fn().mockResolvedValue({
    number: 92, title: "Test", state: "Open", labels: [], assignees: [],
    url: "https://github.com/u/r/issues/92", body: null,
  }),
  hostsList: vi.fn().mockResolvedValue([]),
  workspacePushToHost: vi
    .fn()
    .mockResolvedValue({ ok: true, message: "", remote_path: null, rsync_summary: null }),
  workspacePullBack: vi
    .fn()
    .mockResolvedValue({ ok: true, message: "", rsync_summary: null }),
}));

const openProjectMock = vi.hoisted(() => vi.fn());
const openAddProjectMock = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-project-actions", () => ({
  useProjectActions: () => ({ openProject: openProjectMock, openAddProject: openAddProjectMock }),
}));

let hoverCardStatus: Record<string, unknown> = {};
vi.mock("./workspace-hover-card", async (importOriginal) => {
  const mod =
    await importOriginal<typeof import("./workspace-hover-card")>();
  return {
    ...mod,
    WorkspaceHoverCard: (
      props: Parameters<typeof mod.WorkspaceHoverCard>[0],
    ) => {
      hoverCardStatus[props.workspace.workspace_id] = props.status;
      return <mod.WorkspaceHoverCard {...props} />;
    },
  };
});

vi.mock("@/stores/hosts-store", () => ({
  useHosts: () => [],
}));

let workspaces: WorkspaceSnapshot[] = [];
let paneStatuses: Record<string, PaneStatus> = {};
let activeWorkspaceId = "";
let detectedPorts: PortInfoSnapshot[] = [];

function appStoreState() {
  return {
    appState: {
      workspaces,
      pane_statuses: paneStatuses,
      active_workspace_id: activeWorkspaceId,
      detected_ports: detectedPorts,
    } as unknown as AppStateSnapshot,
    homeDir: "/home/u",
    workspacePushPullInFlight: null,
    workspacePushPullStartedAt: null,
    setWorkspacePushPullInFlight: vi.fn(),
    pendingActiveWorkspaceId: null,
    pendingActivationAt: null,
    beginPendingActivation: vi.fn(),
    clearPendingActivation: vi.fn(),
  };
}

vi.mock("@/stores/app-store", () => {
  const useAppStore = Object.assign(
    vi.fn((selector: (s: unknown) => unknown) => selector(appStoreState())),
    { getState: () => appStoreState() },
  );
  return {
    useAppStore,
    selectActiveWorkspaceId: (s: {
      appState: AppStateSnapshot | null;
      pendingActiveWorkspaceId: string | null;
    }) =>
      (s.pendingActiveWorkspaceId !== null &&
      s.appState?.workspaces.some(
        (w) => w.workspace_id === s.pendingActiveWorkspaceId,
      )
        ? s.pendingActiveWorkspaceId
        : s.appState?.active_workspace_id) ?? null,
    useHomeDir: () => "/home/u",
    useProjectGroupedWorkspaces: (all: WorkspaceSnapshot[]) => {
      const byPath = new Map<string, WorkspaceSnapshot[]>();
      for (const ws of all) {
        const path = ws.project_root ?? ws.cwd;
        byPath.set(path, [...(byPath.get(path) ?? []), ws]);
      }
      return [...byPath.entries()].map(([projectPath, list]) => ({
        projectName: projectPath.split("/").pop() ?? projectPath,
        projectPath,
        workspaces: list,
      }));
    },
  };
});

import {
  SidebarInbox,
  clampTimerDelay,
  compareNewestFirst,
  effectiveActivityAt,
  isSnoozeable,
  isWorkspaceUnread,
  isWrappingUp,
  nextWorkspaceAfterPark,
  selectRange,
  shouldAutoSettle,
  MAX_TIMER_DELAY_MS,
} from "./sidebar-inbox";
import { InboxLifecycle } from "./use-inbox-lifecycle";
import { META_CLUSTER_MIN_WIDTH } from "./sidebar-inbox-card";
import { isPrOnCurrentBranch } from "@/components/github/pr-status-icon";
import {
  __resetSidebarInboxStoreForTests,
  useSidebarInboxStore,
} from "@/stores/sidebar-inbox-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useSidebarDensityStore } from "@/stores/sidebar-density-store";
import {
  activateWorkspace,
  dbSetUiState,
  setWorkspacePinned,
} from "@/tauri/commands";
import { getJumpTarget } from "./sidebar-inbox-jump";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useAgentChatStore } from "@/stores/agent-chat-store";
import { useQuestionAttention } from "@/stores/async-question-attention-store";

let wsCounter = 0;
import type { WorkspacePrRef } from "@/lib/workspace-prs";

/** The stack that motivated multi-PR support: nine PRs opened from one
 *  workspace, `#372` based on `main` and the rest each based on the previous
 *  one. The worktree is left on its own branch, which has no PR of its own —
 *  the agent cut every stack branch with `git branch` and never checked one
 *  out. */
function stackPrs(states: string[]): WorkspacePrRef[] {
  return states.map((state, i) => ({
    number: 372 + i,
    state,
    url: `https://github.com/u/r/pull/${372 + i}`,
    head_branch: `ui-pass/0${i + 1}`,
    base_branch: i === 0 ? "main" : `ui-pass/0${i}`,
    source: "worktree" as const,
    checkout_branch: "goal-passpage-space-task",
  }));
}

function makeWorkspace(
  overrides: Partial<WorkspaceSnapshot> = {},
): WorkspaceSnapshot {
  wsCounter += 1;
  return {
    workspace_id: `ws-${wsCounter}`,
    title: `Workspace ${wsCounter}`,
    workspace_type: "standard",
    cwd: "/home/u/projects/myapp",
    project_root: "/home/u/projects/myapp",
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
    pr_number: null,
    pr_state: null,
    pr_url: null,
    linked_issue: null,
    last_active_at: null,
    last_visited_at: null,
    tabs: [],
    active_tab_id: "",
    active_surface_id: "",
    surfaces: [],
    ...overrides,
  };
}

function surfaceWithPane(paneId: string): SurfaceSnapshot[] {
  return [
    { root: { kind: "pane", pane_id: paneId } },
  ] as unknown as SurfaceSnapshot[];
}

async function renderInbox() {
  const utils = render(
    <TooltipProvider>
      <SidebarInbox />
      <InboxLifecycle />
    </TooltipProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return utils;
}

async function flushRender() {
  const utils = await renderInbox();
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
  return utils;
}

async function rerenderInbox(rerender: (ui: React.ReactElement) => void) {
  rerender(
    <TooltipProvider>
      <SidebarInbox />
      <InboxLifecycle />
    </TooltipProvider>,
  );
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function expandSettled() {
  const header = screen.getByRole("button", { name: /^Settled \(/ });
  if (header.getAttribute("aria-expanded") === "false") {
    fireEvent.click(header);
  }
}

/** Open the project filter dropdown. Radix menus react to pointer events, so
 *  use userEvent rather than fireEvent. */
async function openFilterMenu() {
  await userEvent.click(
    screen.getByRole("button", { name: "Filter by project" }),
  );
}

async function pickFilter(name: string) {
  await openFilterMenu();
  await userEvent.click(await screen.findByRole("menuitemradio", { name }));
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetSidebarInboxStoreForTests();
  useSidebarDensityStore.setState({
    statusSince: {},
    settledAt: {},
    lastSeenAt: {},
    workHistory: {},
  });
  useSettingsStore.setState({ loaded: true, settings: {} });
  persistedSettled = null;
  workspaces = [];
  paneStatuses = {};
  activeWorkspaceId = "";
  detectedPorts = [];
  wsCounter = 0;
  hoverCardStatus = {};
  useQuestionAttention.setState({ revision: -1, workspaces: {} });
});

afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
  });
  cleanup();
});

describe("SidebarInbox — cards", () => {
  it("renders one row per workspace with its project tag", async () => {
    workspaces = [
      makeWorkspace({ title: "Fix scroll pinning" }),
      makeWorkspace({
        title: "Client connection overhaul",
        cwd: "/home/u/projects/vexis",
        project_root: "/home/u/projects/vexis",
      }),
    ];
    await renderInbox();

    expect(screen.getByText("Fix scroll pinning")).toBeInTheDocument();
    expect(screen.getByText("Client connection overhaul")).toBeInTheDocument();
    expect(screen.getAllByRole("img", { name: "myapp" }).length).toBe(1);
    expect(screen.getAllByRole("img", { name: "vexis" }).length).toBe(1);
    expect(
      screen.getByRole("button", { name: "Filter by project" }),
    ).toHaveTextContent("All projects");
  });

  it("shows each row's status word: Working / Needs you / Done", async () => {
    workspaces = [
      makeWorkspace({ surfaces: surfaceWithPane("p1") }),
      makeWorkspace({ surfaces: surfaceWithPane("p2") }),
      makeWorkspace({ surfaces: surfaceWithPane("p3") }),
    ];
    paneStatuses = { p1: "working", p2: "permission", p3: "review" };
    await renderInbox();

    expect(screen.getByText("Working")).toBeInTheDocument();
    expect(screen.getByText("Needs you")).toBeInTheDocument();
    expect(screen.getByText("Done")).toBeInTheDocument();
    expect(screen.queryByText("Waiting for your input")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("region", { name: "Workspaces needing you" }),
    ).not.toBeInTheDocument();
  });

  it("git stats obey the sidebar.show_git_stats setting on a finished row", async () => {
    workspaces = [
      makeWorkspace({
        git_branch: "cm/scroll-pinning",
        git_ahead: 3,
        git_additions: 124,
        git_deletions: 38,
        surfaces: surfaceWithPane("p1"),
      }),
    ];
    paneStatuses = { p1: "review" };
    const { unmount } = await renderInbox();
    expect(screen.getByText("+124")).toBeInTheDocument();
    expect(screen.getByText("−38")).toBeInTheDocument();
    expect(screen.queryByText("cm/scroll-pinning")).not.toBeInTheDocument();
    unmount();

    useSettingsStore.setState({
      loaded: true,
      settings: { "sidebar.show_git_stats": "false" },
    });
    await renderInbox();
    expect(screen.queryByText("+124")).not.toBeInTheDocument();
  });

  it("shows a borderless PR chip (icon + number) on active cards", async () => {
    workspaces = [
      makeWorkspace({
        worktree_path: "/wt/a",
        pr_number: 87,
        pr_state: "OPEN",
        pr_url: "https://github.com/u/r/pull/87",
      }),
      makeWorkspace({
        worktree_path: "/wt/b",
        surfaces: surfaceWithPane("p1"),
        pr_number: 203,
        pr_state: "MERGED",
        pr_url: "https://github.com/u/r/pull/203",
      }),
    ];
    paneStatuses = { p1: "working" };
    await renderInbox();
    const open = screen.getByRole("button", {
      name: "Pull request #87 — open",
    });
    expect(open).toHaveTextContent("#87");
    expect(open.querySelector("svg")).not.toBeNull();
    const merged = screen.getByRole("button", {
      name: "Pull request #203 — merged",
    });
    expect(merged).toHaveTextContent("#203");
    expect(merged.querySelector("svg")).not.toBeNull();
    expect(screen.queryByText("PR #87")).not.toBeInTheDocument();
    expect(screen.queryByText("merged")).not.toBeInTheDocument();
  });

  it("shows the rest of the set on a card that opened more than one PR", async () => {
    workspaces = [
      makeWorkspace({
        worktree_path: "/wt/a",
        git_branch: "goal-passpage-space-task",
        prs: stackPrs([
          "MERGED",
          "MERGED",
          "MERGED",
          "MERGED",
          "OPEN",
          "OPEN",
          "OPEN",
          "OPEN",
          "OPEN",
        ]),
      }),
    ];
    await renderInbox();

    const chip = screen.getByRole("button", {
      name: "Stack of 9 pull requests — 5 open, 4 merged. Opens #372",
    });
    expect(chip.querySelector("[data-pr-stack-icon]")).not.toBeNull();
    expect(chip).toHaveTextContent(/^9$/);
  });

  it("renders the PR chip icon alone when the number is unknown", async () => {
    workspaces = [
      makeWorkspace({
        worktree_path: "/wt/a",
        pr_number: null,
        pr_state: "OPEN",
        pr_url: "https://github.com/u/r/pull/87",
      }),
    ];
    await renderInbox();

    const pr = screen.getByRole("button", { name: "Pull request — open" });
    expect(pr.querySelector("svg")).not.toBeNull();
    expect(pr.textContent).not.toContain("#");
  });

  it("a PR chip with no URL is inert without leaking the click to the card", async () => {
    workspaces = [
      makeWorkspace({
        worktree_path: "/wt/a",
        pr_number: 87,
        pr_state: "OPEN",
        pr_url: null,
      }),
    ];
    await renderInbox();

    const pr = screen.getByRole("button", { name: "Pull request #87 — open" });
    expect(pr).toBeDisabled();
    expect(pr.className).toContain("cursor-default");
    expect(pr.className).not.toContain("pointer-events-none");
    await userEvent.click(pr);
    expect(mockOpenUrl).not.toHaveBeenCalled();
    expect(activateWorkspace).not.toHaveBeenCalled();
  });

  it("Enter and Space on an active card's PR chip do not also activate the card", async () => {
    workspaces = [
      makeWorkspace({
        worktree_path: "/wt/a",
        pr_number: 87,
        pr_state: "OPEN",
        pr_url: "https://github.com/u/r/pull/87",
      }),
    ];
    await renderInbox();

    const card = screen
      .getByRole("button", { name: "Pull request #87 — open" })
      .closest("[data-inbox-card]") as HTMLElement;
    const pr = within(card).getByRole("button", {
      name: "Pull request #87 — open",
    });

    fireEvent.keyDown(pr, { key: "Enter" });
    expect(activateWorkspace).not.toHaveBeenCalled();

    expect(fireEvent.keyDown(pr, { key: " " })).toBe(true);
    expect(activateWorkspace).not.toHaveBeenCalled();

    expect(fireEvent.keyDown(card, { key: " " })).toBe(false);
    expect(activateWorkspace).toHaveBeenCalledWith("ws-1");
  });

  it("shows the provider logo for agent-chat panes in the workspace", async () => {
    workspaces = [
      makeWorkspace({
        title: "Chatting with Claude",
        surfaces: [
          {
            root: {
              kind: "agent_chat",
              pane_id: "p1",
              title: "Agent Chat",
              thread_id: "t1",
              provider: "claude",
              cwd: null,
            },
          },
        ] as unknown as SurfaceSnapshot[],
      }),
      makeWorkspace({ title: "No chat here" }),
    ];
    await renderInbox();

    const claudeCard = screen
      .getByText("Chatting with Claude")
      .closest("[data-inbox-card]") as HTMLElement;
    expect(
      within(claudeCard).getByAltText("Claude"),
    ).toBeInTheDocument();

    const plainCard = screen
      .getByText("No chat here")
      .closest("[data-inbox-card]") as HTMLElement;
    expect(within(plainCard).queryByAltText("Claude")).not.toBeInTheDocument();
  });

  it("clicking a card activates its workspace", async () => {
    workspaces = [makeWorkspace({ title: "Open me" })];
    await renderInbox();
    fireEvent.click(screen.getByText("Open me"));
    expect(activateWorkspace).toHaveBeenCalledWith("ws-1");
  });

  it("renders pinned workspaces first while preserving creation order within each block", async () => {
    workspaces = [
      makeWorkspace({ title: "Old pinned", pinned_at: 100 }),
      makeWorkspace({ title: "Middle normal" }),
      makeWorkspace({ title: "New normal" }),
    ];

    const { container } = await renderInbox();
    const order = [...container.querySelectorAll("[data-inbox-card]")].map(
      (card) => card.getAttribute("data-inbox-card"),
    );

    expect(order).toEqual(["ws-1", "ws-3", "ws-2"]);
    expect(container.querySelector("[data-pinned-divider]")).not.toBeNull();
    expect(screen.getByRole("img", { name: "Pinned workspace" })).toBeInTheDocument();
  });

  it.each([
    ["nothing is pinned", [null, null]],
    ["every card is pinned", [100, 200]],
  ] as const)("draws no pinned divider when %s", async (_label, pins) => {
    workspaces = pins.map((pinned_at) => makeWorkspace({ pinned_at }));

    const { container } = await renderInbox();

    expect(container.querySelectorAll("[data-inbox-card]")).toHaveLength(2);
    expect(container.querySelector("[data-pinned-divider]")).toBeNull();
  });

  it("lets a pinned card unpin directly and offers Pin in an unpinned card menu", async () => {
    workspaces = [
      makeWorkspace({ title: "Pinned work", pinned_at: 100 }),
      makeWorkspace({ title: "Regular work" }),
    ];
    await renderInbox();

    fireEvent.click(screen.getByRole("button", { name: 'Unpin "Pinned work"' }));
    expect(setWorkspacePinned).toHaveBeenCalledWith("ws-1", false);

    const regularCard = screen
      .getByText("Regular work")
      .closest("[data-inbox-card]") as HTMLElement;
    fireEvent.contextMenu(regularCard);
    fireEvent.click(await screen.findByText("Pin workspace"));
    expect(setWorkspacePinned).toHaveBeenCalledWith("ws-2", true);
  });

  it("pinning overrides settled and snoozed presentation without erasing either shelf", async () => {
    persistedSettled = JSON.stringify({
      settled: [{ id: "ws-1", at: 1_000 }],
      snoozed: [{ id: "ws-2", at: 1_000, until: Date.now() + 60_000 }],
      keepActive: [],
      activity: {},
    });
    workspaces = [
      makeWorkspace({ title: "Settled underneath", pinned_at: 100 }),
      makeWorkspace({ title: "Snoozed underneath", pinned_at: 200 }),
    ];

    const { container, rerender } = await renderInbox();
    expect(container.querySelectorAll("[data-inbox-card]")).toHaveLength(2);
    expect(container.querySelector("[data-settled-row]")).toBeNull();
    expect(container.querySelector("[data-snoozed-row]")).toBeNull();
    expect(useSidebarInboxStore.getState().settled.map((entry) => entry.id)).toEqual(["ws-1"]);
    expect(useSidebarInboxStore.getState().snoozed.map((entry) => entry.id)).toEqual(["ws-2"]);

    workspaces = workspaces.map((workspace) =>
      workspace.workspace_id === "ws-1"
        ? { ...workspace, pinned_at: null }
        : workspace,
    );
    await rerenderInbox(rerender);
    await expandSettled();
    expect(container.querySelector('[data-settled-row="ws-1"]')).not.toBeNull();
    expect(container.querySelector('[data-inbox-card="ws-2"]')).not.toBeNull();

    workspaces = workspaces.map((workspace) => ({ ...workspace, pinned_at: null }));
    await rerenderInbox(rerender);
    fireEvent.click(screen.getByRole("button", { name: "Snoozed (1)" }));
    expect(container.querySelector('[data-snoozed-row="ws-2"]')).not.toBeNull();
  });
});

describe("SidebarInbox — project filter", () => {
  it("hosts project creation at the bottom of the menu, not a separate + button", async () => {
    workspaces = [makeWorkspace({ title: "In myapp" })];
    await renderInbox();
    expect(screen.queryByRole("button", { name: "Add repository" })).toBeNull();

    openProjectMock.mockClear();
    await openFilterMenu();
    await userEvent.click(
      await screen.findByRole("menuitem", { name: /Open existing project/ }),
    );
    expect(openProjectMock).toHaveBeenCalledTimes(1);

    await openFilterMenu();
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Create or clone project" }),
    );
    expect(openAddProjectMock).toHaveBeenCalledWith("new");
  });

  it("puts Search and New agent in the same row as the project menu", async () => {
    workspaces = [makeWorkspace({ title: "In myapp" })];
    await renderInbox();
    const row = screen.getByRole("button", { name: "Filter by project" })
      .parentElement as HTMLElement;
    expect(within(row).getByRole("button", { name: "Search" })).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "New agent" })).toBeInTheDocument();
  });

  it("lists each project's active workspace count (and a total on All)", async () => {
    persistedSettled = JSON.stringify([{ id: "ws-3", at: Date.now() }]);
    workspaces = [
      makeWorkspace({ title: "myapp one" }),
      makeWorkspace({ title: "myapp two" }),
      makeWorkspace({ title: "myapp settled" }),
      makeWorkspace({
        title: "vexis one",
        cwd: "/home/u/projects/vexis",
        project_root: "/home/u/projects/vexis",
      }),
    ];
    await renderInbox();

    await openFilterMenu();
    expect(
      await screen.findByRole("menuitemradio", { name: "All projects" }),
    ).toHaveTextContent("3");
    expect(screen.getByRole("menuitemradio", { name: "myapp" })).toHaveTextContent(
      "2",
    );
    expect(screen.getByRole("menuitemradio", { name: "vexis" })).toHaveTextContent(
      "1",
    );
  });

  it("filters both active cards and settled rows by project", async () => {
    persistedSettled = JSON.stringify([{ id: "ws-3", at: Date.now() }]);
    workspaces = [
      makeWorkspace({ title: "In myapp" }),
      makeWorkspace({
        title: "In vexis",
        cwd: "/home/u/projects/vexis",
        project_root: "/home/u/projects/vexis",
      }),
      makeWorkspace({ title: "Settled myapp thing" }),
    ];
    await renderInbox();

    expect(screen.getByText("In myapp")).toBeInTheDocument();
    expect(screen.getByText("In vexis")).toBeInTheDocument();
    await expandSettled();
    expect(screen.getByText("Settled myapp thing")).toBeInTheDocument();

    await pickFilter("vexis");
    expect(screen.queryByText("In myapp")).not.toBeInTheDocument();
    expect(screen.getByText("In vexis")).toBeInTheDocument();
    expect(screen.queryByText("Settled myapp thing")).not.toBeInTheDocument();
    expect(screen.queryByText("Settled")).not.toBeInTheDocument();
  });

  it("shows the filtered empty state when a repo has nothing active", async () => {
    workspaces = [
      makeWorkspace({ title: "In myapp" }),
      makeWorkspace({
        title: "In vexis",
        cwd: "/home/u/projects/vexis",
        project_root: "/home/u/projects/vexis",
      }),
    ];
    persistedSettled = JSON.stringify([{ id: "ws-2", at: Date.now() }]);
    await renderInbox();

    await pickFilter("vexis");
    expect(screen.getByText(/Nothing running in/)).toBeInTheDocument();
    await expandSettled();
    expect(screen.getByText("In vexis")).toBeInTheDocument();
  });

  it("falls back to All projects when the filtered project disappears", async () => {
    workspaces = [
      makeWorkspace({ title: "In myapp" }),
      makeWorkspace({
        title: "In vexis",
        cwd: "/home/u/projects/vexis",
        project_root: "/home/u/projects/vexis",
      }),
    ];
    const { rerender } = await renderInbox();

    await pickFilter("vexis");
    const trigger = screen.getByRole("button", { name: "Filter by project" });
    expect(trigger).toHaveTextContent("vexis");

    workspaces = workspaces.filter((w) => w.workspace_id !== "ws-2");
    rerender(
      <TooltipProvider>
        <SidebarInbox />
        <InboxLifecycle />
      </TooltipProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(trigger).toHaveTextContent("All projects");
    expect(screen.getByText("In myapp")).toBeInTheDocument();
  });
});

describe("SidebarInbox — settle / un-settle", () => {
  it("Settle moves a card below the Settled divider (persisted)", async () => {
    vi.useFakeTimers();
    try {
      workspaces = [
        makeWorkspace({ title: "Ship it" }),
        makeWorkspace({ title: "Keep me active" }),
      ];
      render(
        <TooltipProvider>
          <SidebarInbox />
          <InboxLifecycle />
        </TooltipProvider>,
      );
      await act(async () => {
        await Promise.resolve();
      });

      expect(screen.queryByText("Settled")).not.toBeInTheDocument();

      fireEvent.click(
        screen.getByRole("button", { name: 'Settle "Ship it"' }),
      );
      await act(async () => {
        vi.advanceTimersByTime(250);
      });

      expect(screen.getByText("Settled")).toBeInTheDocument();
      await expandSettled();
      const row = screen
        .getByText("Ship it")
        .closest("[data-settled-row]") as HTMLElement;
      expect(row).not.toBeNull();
      fireEvent.click(
        within(row).getByRole("button", { name: 'Un-settle "Ship it"' }),
      );
      await act(async () => {
        vi.advanceTimersByTime(500);
      });
      expect(screen.queryByText("Settled")).not.toBeInTheDocument();
      expect(
        screen
          .getByText("Ship it")
          .closest("[data-inbox-card]"),
      ).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("dims a settled row at rest and defers the PR color to hover", async () => {
    persistedSettled = JSON.stringify([{ id: "ws-1", at: Date.now() }]);
    workspaces = [
      makeWorkspace({
        title: "Shipped",
        pr_number: 87,
        pr_state: "OPEN",
        pr_url: "https://github.com/u/r/pull/87",
      }),
    ];
    const { container } = await flushRender();

    await expandSettled();
    const row = container.querySelector(
      '[data-settled-row="ws-1"]',
    ) as HTMLElement;
    const title = within(row).getByText("Shipped").className;
    expect(title).toContain("text-subtle-foreground");
    expect(title).toContain("group-hover/settled:text-foreground");
    expect(title).toContain("group-focus-within/settled:text-foreground");
    const tag = within(row).getByRole("img", { name: "myapp" }).className;
    expect(tag).toContain("opacity-60");
    expect(tag).toContain("group-hover/settled:opacity-100");
    expect(tag).toContain("group-focus-within/settled:opacity-100");
    const badge = within(row).getByRole("button", {
      name: "Open PR #87 on GitHub — open",
    });
    expect(badge.className).not.toMatch(/(^|\s)text-status-open\b/);
    expect(badge.className).toContain("group-hover/settled:text-status-open");
    expect(badge.className).toContain(
      "group-focus-within/settled:text-status-open",
    );
  });

  it.each([
    ["the open workspace", "active"],
    ["a multi-selected row", "selected"],
    ["a row holding unread output", "unread"],
    ["a row whose agent wants review", "review"],
  ] as const)("keeps %s at full prominence", async (_label, state) => {
    const base = Date.now();
    workspaces = [
      makeWorkspace({
        title: "Prominent",
        pr_number: 87,
        pr_state: "OPEN",
        pr_url: "https://github.com/u/r/pull/87",
        surfaces: surfaceWithPane("p1"),
        ...(state === "unread"
          ? { last_active_at: base, last_visited_at: null }
          : {}),
      }),
      makeWorkspace({ title: "Untouched" }),
    ];
    if (state === "active") activeWorkspaceId = "ws-1";
    if (state === "review") paneStatuses = { p1: "review" };
    persistInbox({
      settled: workspaces.map((w, i) => ({
        id: w.workspace_id,
        at: base - i * 1000,
      })),
    });
    const { container } = await flushRender();

    await expandSettled();
    const rowFor = (id: string) =>
      container.querySelector(`[data-settled-row="${id}"]`) as HTMLElement;
    if (state === "selected") fireEvent.click(rowFor("ws-1"), { ctrlKey: true });
    const row = rowFor("ws-1");
    expect(within(row).getByText("Prominent").className).not.toContain(
      "text-subtle-foreground",
    );
    expect(
      within(row).getByRole("img", { name: "myapp" }).className,
    ).not.toContain("opacity-60");
    expect(
      within(row).getByRole("button", { name: "Open PR #87 on GitHub — open" })
        .className,
    ).toMatch(/(^|\s)text-status-open\b/);
    expect(within(rowFor("ws-2")).getByText("Untouched").className).toContain(
      "text-subtle-foreground",
    );
  });

  it("hides the Settle button for live / blocked cards, keeps it for idle / review", async () => {
    workspaces = [
      makeWorkspace({ title: "Working card", surfaces: surfaceWithPane("p1") }),
      makeWorkspace({ title: "Blocked card", surfaces: surfaceWithPane("p2") }),
      makeWorkspace({ title: "Idle card" }),
      makeWorkspace({ title: "Review card", surfaces: surfaceWithPane("p3") }),
    ];
    paneStatuses = { p1: "working", p2: "permission", p3: "review" };
    await renderInbox();

    expect(
      screen.queryByRole("button", { name: /^Settle "Working card"/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^Settle "Blocked card"/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /^Settle "Idle card"/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /^Settle "Review card"/ }),
    ).toBeInTheDocument();
  });

  it("auto-un-settles a settled workspace whose agent becomes live (persisted)", async () => {
    persistedSettled = JSON.stringify([{ id: "ws-1", at: Date.now() }]);
    workspaces = [
      makeWorkspace({ title: "Resurfacing work", surfaces: surfaceWithPane("p1") }),
    ];
    paneStatuses = { p1: "working" };
    const { container } = await renderInbox();
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-inbox-card="ws-1"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-settled-row="ws-1"]'),
    ).toBeNull();
    expect(screen.queryByText("Settled")).not.toBeInTheDocument();
    const { dbSetUiState } = await import("@/tauri/commands");
    expect(dbSetUiState).toHaveBeenCalledWith(
      "sidebar.inbox.settled",
      expect.any(String),
    );
  });

  it.each(["MERGED", "CLOSED"])(
    "auto-settles a %s PR immediately, without an idle stamp (persisted)",
    async (prState) => {
      workspaces = [
        makeWorkspace({
          title: "PR finished",
          worktree_path: "/wt/a",
          pr_number: 5,
          pr_state: prState,
        }),
      ];
      const { container } = await flushRender();

      expect(screen.getByText("Settled")).toBeInTheDocument();
      await expandSettled();
      expect(
        container.querySelector('[data-settled-row="ws-1"]'),
      ).not.toBeNull();
      expect(dbSetUiState).toHaveBeenCalledWith(
        "sidebar.inbox.settled",
        expect.any(String),
      );
    },
  );

  it("shows a side-branch PR badge but never settles the card on it", async () => {
    // The workspace is checked out on `fix-ui-borders`; the PR it opened came
    // off `appimage-child-env-hygiene`, a branch it has since left. The badge
    // is the whole point of the fallback and must render like any other. The
    // merge, however, describes a branch the user is not standing on, so the
    // card stays active — its own checkout is still unfinished.
    workspaces = [
      makeWorkspace({
        title: "Side-branch PR",
        worktree_path: "/wt/a",
        git_branch: "fix-ui-borders",
        pr_number: 250,
        pr_state: "MERGED",
        pr_head_branch: "appimage-child-env-hygiene",
        last_active_at: Date.now(),
      }),
    ];
    const { container } = await flushRender();

    expect(container.querySelector('[data-settled-row="ws-1"]')).toBeNull();
    expect(screen.queryByText("Settled")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Pull request #250 — merged" }),
    ).toBeInTheDocument();
    expect(screen.getByText("#250")).toBeInTheDocument();
  });

  it("does NOT settle a stack while any of its PRs is still open", async () => {
    workspaces = [
      makeWorkspace({
        title: "Half-landed stack",
        worktree_path: "/wt/a",
        git_branch: "goal-passpage-space-task",
        last_active_at: Date.now(),
        prs: stackPrs([
          "MERGED",
          "MERGED",
          "MERGED",
          "MERGED",
          "OPEN",
          "OPEN",
          "OPEN",
          "OPEN",
          "OPEN",
        ]),
      }),
    ];
    const { container } = await flushRender();

    expect(container.querySelector('[data-settled-row="ws-1"]')).toBeNull();
    expect(screen.queryByText("Settled")).not.toBeInTheDocument();
  });

  it("does not settle a newly checked-out branch using the previous stack", async () => {
    workspaces = [makeWorkspace({
      title: "New work", worktree_path: "/wt/a", git_branch: "new-work",
      last_active_at: Date.now(), prs: stackPrs(Array(9).fill("MERGED")),
    })];
    const { container } = await flushRender();
    expect(container.querySelector('[data-settled-row="ws-1"]')).toBeNull();
    expect(container.querySelector('[data-inbox-card="ws-1"]')).not.toBeNull();
  });

  it("settles a fully merged stack even though HEAD is on none of its branches", async () => {
    // The mirror image, and why a set of more than one bypasses the
    // side-branch guard: every one of these branches is reachable from this
    // checkout's own HEAD, so the work really is this workspace's and really
    // is done. Judged by `pr_head_branch` alone it would never settle.
    workspaces = [
      makeWorkspace({
        title: "Landed stack",
        worktree_path: "/wt/a",
        git_branch: "goal-passpage-space-task",
        last_active_at: Date.now(),
        prs: stackPrs(Array(9).fill("MERGED")),
      }),
    ];
    const { container } = await flushRender();

    await expandSettled();
    expect(container.querySelector('[data-settled-row="ws-1"]')).not.toBeNull();
  });

  it("still settles on a PR whose head branch IS the checked-out branch", async () => {
    workspaces = [
      makeWorkspace({
        title: "Own-branch PR",
        worktree_path: "/wt/a",
        git_branch: "fix-ui-borders",
        pr_number: 251,
        pr_state: "MERGED",
        pr_head_branch: "fix-ui-borders",
        last_active_at: Date.now(),
      }),
    ];
    const { container } = await flushRender();

    await expandSettled();
    expect(container.querySelector('[data-settled-row="ws-1"]')).not.toBeNull();
  });

  it.each(["working", "permission"] as const)(
    "does NOT auto-settle a merged-PR card while its agent is %s",
    async (status) => {
      workspaces = [
        makeWorkspace({
          title: "Merged but live",
          surfaces: surfaceWithPane("p1"),
          worktree_path: "/wt/a",
          pr_number: 5,
          pr_state: "MERGED",
        }),
      ];
      paneStatuses = { p1: status };
      const { container } = await flushRender();

      expect(screen.queryByText("Settled")).not.toBeInTheDocument();
      expect(
        container.querySelector('[data-inbox-card="ws-1"]'),
      ).not.toBeNull();
    },
  );

  it("keeps the pin on an un-settled card that is also the selected workspace", async () => {
    persistedSettled = JSON.stringify({
      settled: [{ id: "ws-1", at: Date.now() }],
      keepActive: [],
      activity: { "ws-1": Date.now() - 2 * 3_600_000 },
    });
    workspaces = [
      makeWorkspace({
        title: "Kept active",
        worktree_path: "/wt/a",
        pr_number: 5,
        pr_state: "MERGED",
      }),
    ];
    activeWorkspaceId = "ws-1";
    const { container, rerender } = await flushRender();

    const row = container.querySelector(
      '[data-settled-row="ws-1"]',
    ) as HTMLElement;
    expect(row).not.toBeNull();

    fireEvent.click(
      within(row).getByRole("button", { name: 'Un-settle "Kept active"' }),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector('[data-inbox-card="ws-1"]')).not.toBeNull();
    expect(useSidebarInboxStore.getState().keepActive["ws-1"]).toBe(true);

    paneStatuses = { ...paneStatuses };
    rerender(
      <TooltipProvider>
        <SidebarInbox />
        <InboxLifecycle />
      </TooltipProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.querySelector('[data-inbox-card="ws-1"]')).not.toBeNull();
    expect(container.querySelector('[data-settled-row="ws-1"]')).toBeNull();
    expect(screen.queryByText("Settled")).not.toBeInTheDocument();
    expect(useSidebarInboxStore.getState().keepActive["ws-1"]).toBe(true);
  });

  it("does not clear an un-settle pin by repeatedly observing the same review status", async () => {
    persistedSettled = JSON.stringify({
      settled: [{ id: "ws-1", at: Date.now() }],
      keepActive: [],
      activity: {},
    });
    workspaces = [
      makeWorkspace({
        title: "Inspect merged result",
        surfaces: surfaceWithPane("p1"),
        worktree_path: "/wt/a",
        pr_number: 5,
        pr_state: "MERGED",
      }),
    ];
    paneStatuses = { p1: "review" };
    const { container, rerender } = await flushRender();

    await expandSettled();
    const row = container.querySelector(
      '[data-settled-row="ws-1"]',
    ) as HTMLElement;
    fireEvent.click(
      within(row).getByRole("button", {
        name: 'Un-settle "Inspect merged result"',
      }),
    );
    await act(async () => {
      await Promise.resolve();
    });

    paneStatuses = { p1: "review" };
    await rerenderInbox(rerender);

    expect(container.querySelector('[data-inbox-card="ws-1"]')).not.toBeNull();
    expect(container.querySelector('[data-settled-row="ws-1"]')).toBeNull();
    expect(useSidebarInboxStore.getState().keepActive["ws-1"]).toBe(true);

    paneStatuses = { p1: "working" };
    await rerenderInbox(rerender);
    expect(useSidebarInboxStore.getState().keepActive["ws-1"]).toBeUndefined();
    expect(container.querySelector('[data-inbox-card="ws-1"]')).not.toBeNull();

    paneStatuses = { p1: "review" };
    await rerenderInbox(rerender);
    expect(container.querySelector('[data-settled-row="ws-1"]')).not.toBeNull();
  });

  it("preserves a persisted keep-active override on the first status snapshot", async () => {
    persistedSettled = JSON.stringify({
      settled: [],
      keepActive: ["ws-1"],
      activity: {},
    });
    workspaces = [
      makeWorkspace({
        title: "Still inspecting after restart",
        surfaces: surfaceWithPane("p1"),
        worktree_path: "/wt/a",
        pr_number: 5,
        pr_state: "MERGED",
      }),
    ];
    paneStatuses = { p1: "review" };
    const { container } = await flushRender();

    expect(container.querySelector('[data-inbox-card="ws-1"]')).not.toBeNull();
    expect(container.querySelector('[data-settled-row="ws-1"]')).toBeNull();
    expect(useSidebarInboxStore.getState().keepActive["ws-1"]).toBe(true);
  });

  it("flushes a settle that is still animating when the inbox unmounts", async () => {
    vi.useFakeTimers();
    try {
      workspaces = [makeWorkspace({ title: "Ship it" })];
      const { unmount } = render(
        <TooltipProvider>
          <SidebarInbox />
          <InboxLifecycle />
        </TooltipProvider>,
      );
      await act(async () => {
        await Promise.resolve();
      });

      fireEvent.click(
        screen.getByRole("button", { name: 'Settle "Ship it"' }),
      );
      unmount();

      expect(
        useSidebarInboxStore.getState().settled.map((e) => e.id),
      ).toEqual(["ws-1"]);
      const blobs = vi
        .mocked(dbSetUiState)
        .mock.calls.filter(([key]) => key === "sidebar.inbox.settled")
        .map(
          ([, value]) =>
            JSON.parse(value) as { settled: { id: string }[] },
        );
      const lastBlob = blobs[blobs.length - 1];
      expect(lastBlob.settled.map((e) => e.id)).toEqual(["ws-1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-settles a card left idle past the auto-settle window", async () => {
    const old = Date.now() - 4 * 86_400_000;
    persistedSettled = JSON.stringify({
      settled: [],
      keepActive: [],
      activity: { "ws-1": old },
    });
    workspaces = [makeWorkspace({ title: "Stale idle work" })];
    const { container } = await renderInbox();
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText("Settled")).toBeInTheDocument();
    await expandSettled();
    expect(
      container.querySelector('[data-settled-row="ws-1"]'),
    ).not.toBeNull();
  });

  it("never auto-settles a pinned workspace", async () => {
    const old = Date.now() - 4 * 86_400_000;
    persistedSettled = JSON.stringify({
      settled: [],
      keepActive: [],
      activity: { "ws-1": old },
    });
    workspaces = [
      makeWorkspace({ title: "Pinned stale work", pinned_at: Date.now() }),
    ];
    const { container } = await renderInbox();
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.querySelector('[data-inbox-card="ws-1"]')).not.toBeNull();
    expect(container.querySelector('[data-settled-row="ws-1"]')).toBeNull();
    expect(useSidebarInboxStore.getState().settled).toEqual([]);
  });

  it("does not idle-settle when Auto-settle idle work is off", async () => {
    useSettingsStore.setState({
      loaded: true,
      settings: { "sidebar.auto_settle_days": "off" },
    });
    const old = Date.now() - 4 * 86_400_000;
    persistedSettled = JSON.stringify({
      settled: [],
      keepActive: [],
      activity: { "ws-1": old },
    });
    workspaces = [makeWorkspace({ title: "Stale idle work" })];
    const { container } = await renderInbox();
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByText("Settled")).not.toBeInTheDocument();
    expect(container.querySelector('[data-inbox-card="ws-1"]')).not.toBeNull();
  });

  it("settled rows pass the workspace's live agent status to the hover card", async () => {
    persistedSettled = JSON.stringify([{ id: "ws-1", at: Date.now() }]);
    workspaces = [
      makeWorkspace({ title: "Finished work", surfaces: surfaceWithPane("p1") }),
    ];
    paneStatuses = { p1: "review" };
    const { container } = await renderInbox();
    await act(async () => {
      await Promise.resolve();
    });

    await expandSettled();
    expect(container.querySelector('[data-settled-row="ws-1"]')).not.toBeNull();
    expect(hoverCardStatus["ws-1"]).toBe("review");
  });

  it("settled rows have the workspace context menu with Un-settle on top", async () => {
    persistedSettled = JSON.stringify({
      settled: [{ id: "ws-1", at: Date.now() }],
      keepActive: [],
      activity: {},
    });
    workspaces = [makeWorkspace({ title: "Swept aside" })];
    await renderInbox();

    await expandSettled();
    const row = screen
      .getByText("Swept aside")
      .closest("[data-settled-row]") as HTMLElement;
    fireEvent.contextMenu(row);

    expect(await screen.findByText("Un-settle workspace")).toBeInTheDocument();
    expect(screen.getByText("Rename workspace")).toBeInTheDocument();
    expect(screen.getByText("Archive workspace")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Un-settle workspace"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      screen.getByText("Swept aside").closest("[data-inbox-card]"),
    ).not.toBeNull();
  });

  it("card context menu offers Settle only when the guardrail allows it", async () => {
    workspaces = [
      makeWorkspace({ title: "Idle card" }),
      makeWorkspace({
        title: "Busy card",
        surfaces: surfaceWithPane("p1"),
      }),
    ];
    paneStatuses = { p1: "working" };
    await renderInbox();

    fireEvent.contextMenu(
      screen.getByText("Idle card").closest("[data-inbox-card]") as HTMLElement,
    );
    expect(await screen.findByText("Settle workspace")).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Escape" });

    fireEvent.contextMenu(
      screen.getByText("Busy card").closest("[data-inbox-card]") as HTMLElement,
    );
    expect(await screen.findByText("Rename workspace")).toBeInTheDocument();
    expect(screen.queryByText("Settle workspace")).not.toBeInTheDocument();
  });

  it("a persisted settled workspace renders as a settled row on load", async () => {
    persistedSettled = JSON.stringify([{ id: "ws-1", at: Date.now() }]);
    workspaces = [
      makeWorkspace({
        title: "Implement sidebar v2",
        worktree_path: "/wt/a",
        pr_number: 203,
        pr_state: "MERGED",
        pr_url: "https://github.com/u/r/pull/203",
      }),
    ];
    await renderInbox();

    expect(screen.getByText("Settled")).toBeInTheDocument();
    await expandSettled();
    const row = screen
      .getByText("Implement sidebar v2")
      .closest("[data-settled-row]") as HTMLElement;
    expect(row).not.toBeNull();
    const pr = within(row).getByRole("button", {
      name: "Open PR #203 on GitHub — merged",
    });
    expect(pr).toHaveTextContent("#203");
    useUIStore.setState({ showPullRequests: false, pendingPrSelection: null });
    fireEvent.click(pr);
    expect(mockOpenUrl).not.toHaveBeenCalled();
    expect(useUIStore.getState().pendingPrSelection).toMatchObject({ number: 203 });
    useUIStore.setState({ showPullRequests: false, pendingPrSelection: null });
    fireEvent.click(pr, { ctrlKey: true });
    await vi.waitFor(() =>
      expect(mockOpenUrl).toHaveBeenCalledWith("https://github.com/u/r/pull/203"),
    );
    expect(useUIStore.getState().showPullRequests).toBe(false);
  });

  it("Enter on the PR badge does not also activate the settled row", async () => {
    persistedSettled = JSON.stringify([{ id: "ws-1", at: Date.now() }]);
    workspaces = [
      makeWorkspace({
        title: "Implement sidebar v2",
        worktree_path: "/wt/a",
        pr_number: 203,
        pr_state: "MERGED",
        pr_url: "https://github.com/u/r/pull/203",
      }),
    ];
    await renderInbox();

    await expandSettled();
    const row = screen
      .getByText("Implement sidebar v2")
      .closest("[data-settled-row]") as HTMLElement;
    const pr = within(row).getByRole("button", {
      name: "Open PR #203 on GitHub — merged",
    });

    fireEvent.keyDown(pr, { key: "Enter" });
    expect(activateWorkspace).not.toHaveBeenCalled();

    fireEvent.keyDown(row, { key: "Enter" });
    expect(activateWorkspace).toHaveBeenCalledWith("ws-1");
  });
});

describe("SidebarInbox — jump-to-card shortcuts", () => {
  it("publishes the visible active-card ids to the jump module in view order, scoped by the filter", async () => {
    workspaces = [
      makeWorkspace({ title: "First" }),
      makeWorkspace({
        title: "Second",
        cwd: "/home/u/projects/vexis",
        project_root: "/home/u/projects/vexis",
      }),
      makeWorkspace({ title: "Third" }),
    ];
    await renderInbox();

    expect(getJumpTarget(1)).toBe("ws-3");
    expect(getJumpTarget(2)).toBe("ws-2");
    expect(getJumpTarget(3)).toBe("ws-1");
    expect(getJumpTarget(4)).toBeNull();

    await pickFilter("vexis");
    expect(getJumpTarget(1)).toBe("ws-2");
    expect(getJumpTarget(2)).toBeNull();
  });

  it("shows a numbered badge on each visible card while the modifier is held, and hides it on release", async () => {
    workspaces = [
      makeWorkspace({ title: "Alpha" }),
      makeWorkspace({ title: "Beta" }),
    ];
    await renderInbox();

    expect(screen.queryByText("1")).not.toBeInTheDocument();
    expect(screen.queryByText("2")).not.toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt" }));
    });
    expect(screen.getByText("1")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt" }));
    });
    expect(screen.queryByText("1")).not.toBeInTheDocument();
    expect(screen.queryByText("2")).not.toBeInTheDocument();
  });
});

describe("SidebarInbox — parked shelves anchor to the bottom", () => {
  it("wraps the settled shelf in a bottom-anchored group below the active cards", async () => {
    const active = makeWorkspace();
    const parked = makeWorkspace();
    workspaces = [active, parked];
    persistedSettled = JSON.stringify({
      settled: [{ id: parked.workspace_id, at: Date.now() }],
      keepActive: [],
      activity: {},
    });
    const { container } = await renderInbox();

    const shelves = container.querySelector("[data-parked-shelves]");
    expect(shelves).not.toBeNull();
    expect(shelves).toHaveClass("mt-auto");
    await expandSettled();
    expect(shelves!.querySelector("[data-settled-row]")).not.toBeNull();
    const card = container.querySelector(`[data-inbox-card="${active.workspace_id}"]`);
    expect(card).not.toBeNull();
    expect(shelves!.contains(card)).toBe(false);
  });

  it("puts the snoozed shelf in the same bottom-anchored group", async () => {
    const active = makeWorkspace();
    const snoozed = makeWorkspace();
    workspaces = [active, snoozed];
    persistedSettled = JSON.stringify({
      settled: [],
      snoozed: [{ id: snoozed.workspace_id, at: Date.now(), until: Date.now() + 60_000 }],
      keepActive: [],
      activity: {},
    });
    const { container } = await renderInbox();

    const shelves = container.querySelector("[data-parked-shelves]");
    expect(shelves).not.toBeNull();
    const header = screen.getByRole("button", { name: "Snoozed (1)" });
    const toggles = container.querySelector("[data-shelf-toggles]");
    expect(toggles).not.toBeNull();
    expect(toggles!.contains(header)).toBe(true);
    expect(toggles).toHaveClass("sticky", "bottom-0");
    expect(shelves!.nextElementSibling).toBe(toggles);
  });

  it("renders no parked group when nothing is settled or snoozed", async () => {
    workspaces = [makeWorkspace()];
    const { container } = await renderInbox();
    expect(container.querySelector("[data-parked-shelves]")).toBeNull();
  });
});

describe("SidebarInbox — settled-tail pagination", () => {
  it("collapses a long settled list to a head with a Show-more button", async () => {
    const at = Date.now();
    workspaces = Array.from({ length: 14 }, () => makeWorkspace());
    persistedSettled = JSON.stringify({
      settled: workspaces.map((w) => ({ id: w.workspace_id, at })),
      keepActive: [],
      activity: {},
    });
    const { container } = await renderInbox();

    await expandSettled();
    expect(container.querySelectorAll("[data-settled-row]").length).toBe(10);
    const more = screen.getByRole("button", {
      name: /Show 4 more settled workspaces \(4 hidden\)/,
    });
    expect(more).toHaveTextContent("Show 4 more (4 hidden)");

    fireEvent.click(more);
    expect(container.querySelectorAll("[data-settled-row]").length).toBe(14);
    expect(container.querySelector("[data-settled-more]")).toBeNull();
  });

  it("drops the button when a repo filter scopes down, and resets paging on filter change", async () => {
    const at = Date.now();
    const myapp = Array.from({ length: 8 }, () => makeWorkspace());
    const vexis = Array.from({ length: 4 }, () =>
      makeWorkspace({
        cwd: "/home/u/projects/vexis",
        project_root: "/home/u/projects/vexis",
      }),
    );
    workspaces = [...myapp, ...vexis];
    persistedSettled = JSON.stringify({
      settled: workspaces.map((w) => ({ id: w.workspace_id, at })),
      keepActive: [],
      activity: {},
    });
    const { container } = await renderInbox();

    await expandSettled();
    expect(container.querySelectorAll("[data-settled-row]").length).toBe(10);
    fireEvent.click(
      container.querySelector("[data-settled-more]") as HTMLElement,
    );
    expect(container.querySelectorAll("[data-settled-row]").length).toBe(12);

    await pickFilter("vexis");
    await vi.waitFor(() =>
      expect(container.querySelectorAll("[data-settled-row]").length).toBe(4),
    );
    expect(container.querySelector("[data-settled-more]")).toBeNull();

    await pickFilter("All projects");
    await vi.waitFor(() =>
      expect(container.querySelectorAll("[data-settled-row]").length).toBe(10),
    );
    expect(container.querySelector("[data-settled-more]")).not.toBeNull();
  });
});

function persistInbox(blob: {
  settled?: unknown[];
  snoozed?: unknown[];
  keepActive?: string[];
  activity?: Record<string, number>;
}) {
  persistedSettled = JSON.stringify({
    settled: [],
    snoozed: [],
    keepActive: [],
    activity: {},
    ...blob,
  });
}

function cardOrder(container: HTMLElement): (string | null)[] {
  return [...container.querySelectorAll("[data-inbox-card]")].map((el) =>
    el.getAttribute("data-inbox-card"),
  );
}

function settledOrder(container: HTMLElement): (string | null)[] {
  return [...container.querySelectorAll("[data-settled-row]")].map((el) =>
    el.getAttribute("data-settled-row"),
  );
}

describe("SidebarInbox — card ordering", () => {
  it("does not reorder cards when an agent's status changes", async () => {
    workspaces = [
      makeWorkspace({ title: "One", surfaces: surfaceWithPane("p1") }),
      makeWorkspace({ title: "Two", surfaces: surfaceWithPane("p2") }),
      makeWorkspace({ title: "Three", surfaces: surfaceWithPane("p3") }),
    ];
    const { container, rerender } = await flushRender();
    expect(cardOrder(container)).toEqual(["ws-3", "ws-2", "ws-1"]);

    paneStatuses = { p1: "working", p3: "permission" };
    await rerenderInbox(rerender);

    expect(cardOrder(container)).toEqual(["ws-3", "ws-2", "ws-1"]);
    expect(getJumpTarget(1)).toBe("ws-3");
  });

});

describe("SidebarInbox — wrapping-up tier", () => {
  function readStamps(base: number) {
    return { last_active_at: base - 600_000, last_visited_at: base - 60_000 };
  }
  function unreadStamps(base: number) {
    return { last_active_at: base - 60_000, last_visited_at: base - 600_000 };
  }

  function divider(container: HTMLElement) {
    return container.querySelector("[data-wrapping-up-divider]");
  }

  function belowDivider(container: HTMLElement, id: string) {
    const rule = divider(container);
    const card = container.querySelector(`[data-inbox-card="${id}"]`);
    if (!rule || !card) return false;
    return Boolean(
      rule.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
  }

  it("keeps a draft-PR card in the top tier", async () => {
    const base = Date.now();
    workspaces = [
      makeWorkspace({ title: "Plain work" }),
      makeWorkspace({
        title: "Still drafting",
        worktree_path: "/wt/a",
        pr_number: 12,
        pr_state: "DRAFT",
        ...readStamps(base),
      }),
    ];
    const { container } = await flushRender();

    expect(divider(container)).toBeNull();
    expect(cardOrder(container)).toEqual(["ws-2", "ws-1"]);
  });

  it("drops an open-PR card that is idle and already read below the divider", async () => {
    const base = Date.now();
    workspaces = [
      makeWorkspace({ title: "Handed off", worktree_path: "/wt/a", pr_number: 12, pr_state: "OPEN", ...readStamps(base) }),
      makeWorkspace({ title: "Live work" }),
    ];
    const { container } = await flushRender();

    expect(screen.getByRole("button", { name: /^Wrapping up \(/ })).toBeInTheDocument();
    expect(belowDivider(container, "ws-1")).toBe(true);
    expect(
      screen.getByRole("button", { name: 'Settle "Handed off"' }),
    ).toBeInTheDocument();
    expect(cardOrder(container)).toEqual(["ws-2", "ws-1"]);
    const shelves = container.querySelector("[data-parked-shelves]");
    expect(shelves!.contains(divider(container))).toBe(true);
    expect(
      shelves!.contains(container.querySelector('[data-inbox-card="ws-2"]')),
    ).toBe(false);
  });

  it("collapses and expands the tier from its header", async () => {
    const base = Date.now();
    workspaces = [
      makeWorkspace({ title: "Handed off", worktree_path: "/wt/a", pr_number: 12, pr_state: "OPEN", ...readStamps(base) }),
      makeWorkspace({ title: "Live work" }),
    ];
    const { container } = await flushRender();

    const header = screen.getByRole("button", { name: "Wrapping up (1)" });
    expect(header).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "false");
    await vi.waitFor(() => expect(cardOrder(container)).toEqual(["ws-2"]));
    expect(getJumpTarget(2)).toBeNull();

    fireEvent.click(header);
    expect(cardOrder(container)).toEqual(["ws-2", "ws-1"]);
  });

  it("keeps an unread open-PR card on top — unseen news outranks the PR", async () => {
    const base = Date.now();
    workspaces = [
      makeWorkspace({
        title: "PR open, unread",
        worktree_path: "/wt/a",
        pr_number: 12,
        pr_state: "OPEN",
        ...unreadStamps(base),
      }),
    ];
    const { container } = await flushRender();

    expect(divider(container)).toBeNull();
    expect(
      screen.getByText("PR open, unread").closest("[data-inbox-card]"),
    ).toHaveAttribute("data-unread", "true");
  });

  it("returns an open-PR card to the top while its agent works, and back down when it goes idle", async () => {
    const base = Date.now();
    workspaces = [
      makeWorkspace({
        title: "Follow-up sent",
        surfaces: surfaceWithPane("p1"),
        worktree_path: "/wt/a",
        pr_number: 12,
        pr_state: "OPEN",
        ...readStamps(base),
      }),
      makeWorkspace({ title: "Other work" }),
    ];
    paneStatuses = { p1: "working" };
    const { container, rerender } = await flushRender();

    expect(divider(container)).toBeNull();
    expect(cardOrder(container)).toEqual(["ws-2", "ws-1"]);

    paneStatuses = {};
    await rerenderInbox(rerender);
    expect(belowDivider(container, "ws-1")).toBe(true);
  });

  it("numbers the jump targets straight through the divider", async () => {
    const base = Date.now();
    workspaces = [
      makeWorkspace({
        title: "Winding down",
        worktree_path: "/wt/a",
        pr_number: 12,
        pr_state: "OPEN",
        ...readStamps(base),
      }),
      makeWorkspace({ title: "Middle" }),
      makeWorkspace({ title: "Newest" }),
    ];
    const { container } = await flushRender();

    expect(cardOrder(container)).toEqual(["ws-3", "ws-2", "ws-1"]);
    expect([getJumpTarget(1), getJumpTarget(2), getJumpTarget(3)]).toEqual(
      cardOrder(container),
    );
  });

  it("shift-click ranges span the divider in visual order", async () => {
    const base = Date.now();
    workspaces = [
      makeWorkspace({
        title: "Winding down",
        worktree_path: "/wt/a",
        pr_number: 12,
        pr_state: "OPEN",
        ...readStamps(base),
      }),
      makeWorkspace({ title: "Middle" }),
      makeWorkspace({ title: "Newest" }),
    ];
    const { container } = await flushRender();

    const cards = [...container.querySelectorAll("[data-inbox-card]")];
    fireEvent.click(cards[0], { ctrlKey: true });
    fireEvent.click(cards[2], { shiftKey: true });
    fireEvent.contextMenu(cards[2]);

    expect(await screen.findByText("Settle (3)")).toBeInTheDocument();
  });

  it("still auto-settles a merged PR rather than demoting it", async () => {
    persistInbox({ activity: { "ws-1": Date.now() - 2 * 3_600_000 } });
    workspaces = [
      makeWorkspace({
        title: "Merged and idle",
        worktree_path: "/wt/a",
        pr_number: 5,
        pr_state: "MERGED",
      }),
    ];
    const { container } = await flushRender();

    expect(divider(container)).toBeNull();
    await expandSettled();
    expect(container.querySelector('[data-settled-row="ws-1"]')).not.toBeNull();
  });

  it("keeps counting wrapping-up workspaces in the project filter counts", async () => {
    const base = Date.now();
    workspaces = [
      makeWorkspace({
        title: "Winding down",
        worktree_path: "/wt/a",
        pr_number: 12,
        pr_state: "OPEN",
        ...readStamps(base),
      }),
      makeWorkspace({ title: "Live work" }),
    ];
    await flushRender();
    await openFilterMenu();

    const all = await screen.findByRole("menuitemradio", { name: "All projects" });
    expect(all).toHaveTextContent("2");
  });
});

describe("SidebarInbox — idle-clock seeding", () => {
  it("seeds the first-seen baseline from the backend's last_active_at", async () => {
    workspaces = [
      makeWorkspace({
        title: "Untouched for days",
        last_active_at: Date.now() - 4 * 86_400_000,
      }),
    ];
    const { container } = await flushRender();

    await expandSettled();
    expect(
      container.querySelector('[data-settled-row="ws-1"]'),
    ).not.toBeNull();
    expect(useSidebarInboxStore.getState().activity["ws-1"]).toBeLessThan(
      Date.now() - 3 * 86_400_000,
    );
  });

  it("settles stale work on upgrade even though the old build already stamped it", async () => {
    const installedAt = Date.now() - 60_000;
    persistedSettled = JSON.stringify({
      settled: [],
      snoozed: [],
      keepActive: [],
      activity: { "ws-1": installedAt },
    });
    workspaces = [
      makeWorkspace({
        title: "Dead for two months",
        last_active_at: Date.now() - 60 * 86_400_000,
      }),
    ];
    const { container } = await flushRender();

    await expandSettled();
    expect(
      container.querySelector('[data-settled-row="ws-1"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-inbox-card="ws-1"]')).toBeNull();
  });

  it("may idle-settle the focused workspace without navigating away", async () => {
    workspaces = [
      makeWorkspace({
        title: "Open right now",
        last_active_at: Date.now() - 9 * 86_400_000,
      }),
    ];
    activeWorkspaceId = "ws-1";
    const { container } = await flushRender();

    expect(container.querySelector('[data-inbox-card="ws-1"]')).toBeNull();
    const row = container.querySelector(
      '[data-settled-row="ws-1"]',
    ) as HTMLElement;
    expect(row).not.toBeNull();
    expect(row).toHaveAttribute("data-active", "true");
    expect(activateWorkspace).not.toHaveBeenCalled();
  });
});

describe("SidebarInbox — snooze shelf", () => {
  it("renders snoozed workspaces on a shelf that is collapsed by default", async () => {
    const base = Date.now();
    persistInbox({
      snoozed: [{ id: "ws-1", at: base, until: base + 3 * 3_600_000 + 30_000 }],
    });
    workspaces = [
      makeWorkspace({ title: "Come back later" }),
      makeWorkspace({ title: "Still active" }),
    ];
    const { container } = await flushRender();

    const header = screen.getByRole("button", { name: "Snoozed (1)" });
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(header).toHaveTextContent(/^Snoozed1$/);
    expect(container.querySelector("[data-snoozed-row]")).toBeNull();
    expect(container.querySelector('[data-inbox-card="ws-1"]')).toBeNull();

    fireEvent.click(header);
    expect(
      container.querySelector('[data-snoozed-row="ws-1"]'),
    ).not.toBeNull();
    expect(screen.getByLabelText(/^Wakes in 3h/)).toBeInTheDocument();
    expect(screen.getByText("Come back later")).toBeInTheDocument();
  });

  it("snoozed rows pass the workspace's live agent status to the hover card", async () => {
    const base = Date.now();
    persistInbox({
      snoozed: [{ id: "ws-1", at: base, until: base + 3 * 3_600_000 }],
    });
    workspaces = [
      makeWorkspace({ title: "Deferred work", surfaces: surfaceWithPane("p1") }),
    ];
    paneStatuses = { p1: "review" };
    const { container } = await flushRender();

    fireEvent.click(screen.getByRole("button", { name: "Snoozed (1)" }));
    expect(
      container.querySelector('[data-snoozed-row="ws-1"]'),
    ).not.toBeNull();
    expect(hoverCardStatus["ws-1"]).toBe("review");
  });

  it("wakes a snoozed workspace whose wake time has already passed", async () => {
    const base = Date.now();
    persistInbox({ snoozed: [{ id: "ws-1", at: base - 1000, until: base - 1 }] });
    workspaces = [makeWorkspace({ title: "Due back" })];
    const { container } = await flushRender();

    expect(container.querySelector('[data-inbox-card="ws-1"]')).not.toBeNull();
    expect(screen.queryByText("Snoozed")).not.toBeInTheDocument();
    expect(useSidebarInboxStore.getState().snoozed).toEqual([]);
  });

  it("arms a precise timer so a wake is not late by up to a coarse tick", async () => {
    vi.useFakeTimers();
    try {
      const base = Date.now();
      persistInbox({ snoozed: [{ id: "ws-1", at: base, until: base + 5_000 }] });
      workspaces = [makeWorkspace({ title: "Five seconds out" })];
      const { container } = render(
        <TooltipProvider>
          <SidebarInbox />
          <InboxLifecycle />
        </TooltipProvider>,
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(container.querySelector('[data-inbox-card="ws-1"]')).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(
        container.querySelector('[data-inbox-card="ws-1"]'),
      ).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("survives a far-future wake instead of firing the timer immediately", async () => {
    const base = Date.now();
    const until = base + 400 * 86_400_000;
    persistInbox({ snoozed: [{ id: "ws-1", at: base, until }] });
    workspaces = [makeWorkspace({ title: "Far future" })];
    const { container } = await flushRender();

    expect(container.querySelector('[data-inbox-card="ws-1"]')).toBeNull();
    expect(useSidebarInboxStore.getState().snoozed).toHaveLength(1);
    expect(clampTimerDelay(until - base)).toBe(MAX_TIMER_DELAY_MS);
  });

  it("wakes a snoozed workspace immediately when its agent raises a hand", async () => {
    const base = Date.now();
    persistInbox({
      snoozed: [{ id: "ws-1", at: base, until: base + 7 * 86_400_000 }],
    });
    workspaces = [
      makeWorkspace({ title: "Blocked behind a shelf", surfaces: surfaceWithPane("p1") }),
    ];
    paneStatuses = { p1: "permission" };
    const { container } = await flushRender();

    expect(container.querySelector('[data-inbox-card="ws-1"]')).not.toBeNull();
    expect(screen.queryByText("Snoozed")).not.toBeInTheDocument();
  });

  it("Wake now returns a snoozed row to the active list", async () => {
    const base = Date.now();
    persistInbox({
      snoozed: [{ id: "ws-1", at: base, until: base + 7 * 86_400_000 }],
    });
    workspaces = [makeWorkspace({ title: "Deferred" })];
    const { container } = await flushRender();

    fireEvent.click(screen.getByRole("button", { name: "Snoozed (1)" }));
    fireEvent.click(
      screen.getByRole("button", { name: 'Wake "Deferred" now' }),
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.querySelector('[data-inbox-card="ws-1"]')).not.toBeNull();
    expect(useSidebarInboxStore.getState().keepActive["ws-1"]).toBe(true);
  });

  it("keeps the open workspace visible even while the snooze shelf is collapsed", async () => {
    const base = Date.now();
    persistInbox({
      snoozed: [
        { id: "ws-1", at: base, until: base + 3_600_000 },
        { id: "ws-2", at: base, until: base + 7_200_000 },
      ],
    });
    workspaces = [
      makeWorkspace({ title: "Hidden one" }),
      makeWorkspace({ title: "The one you are looking at" }),
    ];
    activeWorkspaceId = "ws-2";
    const { container } = await flushRender();

    expect(container.querySelectorAll("[data-snoozed-row]").length).toBe(1);
    expect(
      container.querySelector('[data-snoozed-row="ws-2"]'),
    ).toHaveAttribute("aria-current", "page");
  });
});

describe("SidebarInbox — settled shelf polish", () => {
  it("orders settled rows by when the work ended, and labels them from the same stamp", async () => {
    const base = Date.now();
    persistInbox({
      settled: [
        { id: "ws-1", at: base, workEndedAt: base - 5 * 3_600_000 - 30_000 },
        { id: "ws-2", at: base - 3_600_000, workEndedAt: base - 630_000 },
      ],
    });
    workspaces = [
      makeWorkspace({ title: "Old work, swept late" }),
      makeWorkspace({ title: "Recent work" }),
    ];
    const { container } = await flushRender();

    await expandSettled();
    expect(settledOrder(container)).toEqual(["ws-2", "ws-1"]);
    const oldRow = container.querySelector(
      '[data-settled-row="ws-1"]',
    ) as HTMLElement;
    expect(within(oldRow).getByText("5h")).toBeInTheDocument();
    const recentRow = container.querySelector(
      '[data-settled-row="ws-2"]',
    ) as HTMLElement;
    expect(within(recentRow).getByText("10m")).toBeInTheDocument();
  });

  it("shows a count in the Settled header and starts collapsed until clicked", async () => {
    const base = Date.now();
    workspaces = Array.from({ length: 3 }, () => makeWorkspace());
    persistInbox({
      settled: workspaces.map((w, i) => ({ id: w.workspace_id, at: base - i })),
    });
    const { container } = await flushRender();

    const header = screen.getByRole("button", { name: "Settled (3)" });
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelectorAll("[data-settled-row]").length).toBe(0);

    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelectorAll("[data-settled-row]").length).toBe(3);
  });

  it("keeps the open workspace's settled row visible while the shelf is collapsed", async () => {
    const base = Date.now();
    workspaces = Array.from({ length: 3 }, () => makeWorkspace());
    persistInbox({
      settled: workspaces.map((w, i) => ({ id: w.workspace_id, at: base - i })),
    });
    activeWorkspaceId = "ws-2";
    const { container } = await flushRender();

    expect(
      screen.getByRole("button", { name: "Settled (3)" }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(settledOrder(container)).toEqual(["ws-2"]);
  });

  it("forces the open workspace's settled row past the Show-more cut", async () => {
    const base = Date.now();
    workspaces = Array.from({ length: 14 }, () => makeWorkspace());
    persistInbox({
      settled: workspaces.map((w, i) => ({
        id: w.workspace_id,
        at: base - i * 1000,
      })),
    });
    activeWorkspaceId = "ws-14";
    const { container } = await flushRender();

    await expandSettled();
    const rows = settledOrder(container);
    expect(rows).toHaveLength(11);
    expect(rows).toContain("ws-14");
    expect(
      screen.getByRole("button", {
        name: /Show 3 more settled workspaces \(3 hidden\)/,
      }),
    ).toBeInTheDocument();
  });
});

describe("SidebarInbox — blocked work on the settled shelf", () => {
  it("a blocked settled workspace comes back as a rendered row", async () => {
    workspaces = [
      ...Array.from({ length: 11 }, () => makeWorkspace()),
      makeWorkspace({
        title: "Blocked but settled",
        surfaces: surfaceWithPane("p-blocked"),
      }),
    ];
    paneStatuses = { "p-blocked": "permission" };
    persistInbox({
      settled: workspaces.map((w) => ({ id: w.workspace_id, at: Date.now() })),
    });
    const { container } = await flushRender();

    const card = container.querySelector('[data-inbox-card="ws-12"]') as HTMLElement;
    expect(card).not.toBeNull();
    expect(container.querySelector('[data-settled-row="ws-12"]')).toBeNull();
    expect(within(card).getByText("Needs you")).toBeInTheDocument();

    fireEvent.click(card);
    await act(async () => {
      await Promise.resolve();
    });
    expect(activateWorkspace).toHaveBeenCalledWith("ws-12");
  });
});

describe("SidebarInbox — multi-select + bulk actions", () => {
  function clickRow(el: Element, opts: MouseEventInit = {}) {
    fireEvent.click(el, opts);
  }

  it("shift-click selects a range over the rendered rows only", async () => {
    const base = Date.now();
    workspaces = Array.from({ length: 12 }, () => makeWorkspace());
    persistInbox({
      settled: workspaces.map((w, i) => ({
        id: w.workspace_id,
        at: base - i * 1000,
      })),
    });
    const { container } = await flushRender();

    await expandSettled();
    const rows = [...container.querySelectorAll("[data-settled-row]")];
    expect(rows).toHaveLength(10);
    clickRow(rows[0]);
    clickRow(rows[9], { shiftKey: true });

    fireEvent.contextMenu(rows[9]);
    expect(await screen.findByText("Settle (10)")).toBeInTheDocument();
    expect(screen.queryByText("Settle (12)")).not.toBeInTheDocument();
  });

  it("bulk-settles every selected row and clears the selection", async () => {
    const base = Date.now();
    workspaces = Array.from({ length: 4 }, () => makeWorkspace());
    persistInbox({
      snoozed: workspaces.map((w) => ({
        id: w.workspace_id,
        at: base,
        until: base + 7 * 86_400_000,
      })),
    });
    const { container } = await flushRender();

    fireEvent.click(screen.getByRole("button", { name: "Snoozed (4)" }));
    const rows = [...container.querySelectorAll("[data-snoozed-row]")];
    clickRow(rows[0]);
    clickRow(rows[2], { shiftKey: true });

    fireEvent.contextMenu(rows[1]);
    expect(await screen.findByText("Snooze (3)")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Settle (3)"));
    await act(async () => {
      await Promise.resolve();
    });

    const state = useSidebarInboxStore.getState();
    expect(state.settled.map((e) => e.id).sort()).toEqual([
      "ws-1",
      "ws-2",
      "ws-3",
    ]);
    expect(state.snoozed.map((e) => e.id)).toEqual(["ws-4"]);
  });

  it("ctrl-click toggles a row in and out of the selection", async () => {
    const base = Date.now();
    workspaces = Array.from({ length: 3 }, () => makeWorkspace());
    persistInbox({
      settled: workspaces.map((w, i) => ({
        id: w.workspace_id,
        at: base - i * 1000,
      })),
    });
    const { container } = await flushRender();

    await expandSettled();
    const rows = [...container.querySelectorAll("[data-settled-row]")];
    clickRow(rows[0], { ctrlKey: true });
    clickRow(rows[1], { ctrlKey: true });
    clickRow(rows[2], { ctrlKey: true });
    clickRow(rows[2], { ctrlKey: true });

    fireEvent.contextMenu(rows[0]);
    expect(await screen.findByText("Settle (2)")).toBeInTheDocument();
  });

  it.each([
    ["settled", "Enter"],
    ["snoozed", " "],
  ] as const)(
    "collapses a multi-selection when a %s row is activated by keyboard",
    async (shelf, key) => {
      const base = Date.now();
      workspaces = Array.from({ length: 3 }, () => makeWorkspace());
      const entries = workspaces.map((w, i) => ({
        id: w.workspace_id,
        at: base - i * 1000,
        until: base + 7 * 86_400_000,
      }));
      persistInbox(shelf === "settled" ? { settled: entries } : { snoozed: entries });
      const { container } = await flushRender();

      if (shelf === "settled") await expandSettled();
      else fireEvent.click(screen.getByRole("button", { name: "Snoozed (3)" }));
      const rows = [...container.querySelectorAll(`[data-${shelf}-row]`)];
      clickRow(rows[0], { ctrlKey: true });
      clickRow(rows[1], { ctrlKey: true });
      expect(container.querySelectorAll("[data-selected]")).toHaveLength(2);

      fireEvent.keyDown(rows[2], { key });
      expect(container.querySelectorAll("[data-selected]")).toHaveLength(0);
    },
  );

  it("clears the selection when the project filter changes", async () => {
    const base = Date.now();
    workspaces = [
      makeWorkspace({ title: "myapp one" }),
      makeWorkspace({ title: "myapp two" }),
      makeWorkspace({
        title: "vexis one",
        cwd: "/home/u/projects/vexis",
        project_root: "/home/u/projects/vexis",
      }),
    ];
    persistInbox({
      settled: workspaces.map((w, i) => ({
        id: w.workspace_id,
        at: base - i * 1000,
      })),
    });
    const { container } = await flushRender();

    await expandSettled();
    const rows = [...container.querySelectorAll("[data-settled-row]")];
    clickRow(rows[0], { ctrlKey: true });
    clickRow(rows[1], { ctrlKey: true });

    await pickFilter("myapp");
    const scoped = [...container.querySelectorAll("[data-settled-row]")];
    fireEvent.contextMenu(scoped[0]);
    expect(await screen.findByText("Rename workspace")).toBeInTheDocument();
    expect(screen.queryByText(/^Settle \(/)).not.toBeInTheDocument();
  });

  it("survives the shelf chrome — collapsing or paging is not a click on the list", async () => {
    const base = Date.now();
    const active = [
      makeWorkspace({ title: "Active one" }),
      makeWorkspace({ title: "Active two" }),
    ];
    const parked = Array.from({ length: 12 }, () => makeWorkspace());
    workspaces = [...active, ...parked];
    persistInbox({
      settled: parked.map((w, i) => ({ id: w.workspace_id, at: base - i * 1000 })),
    });
    const { container } = await flushRender();

    const cards = [...container.querySelectorAll("[data-inbox-card]")];
    clickRow(cards[0], { ctrlKey: true });
    clickRow(cards[1], { ctrlKey: true });

    await expandSettled();
    fireEvent.click(
      screen.getByRole("button", { name: /^Show 2 more settled/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Settled \(/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Settled \(/ }));

    fireEvent.contextMenu(cards[0]);
    expect(await screen.findByText("Settle (2)")).toBeInTheDocument();
  });

  it("un-hides, rather than un-ticks, rows a collapsed shelf took off screen", async () => {
    const base = Date.now();
    workspaces = Array.from({ length: 3 }, () => makeWorkspace());
    persistInbox({
      settled: workspaces.map((w, i) => ({
        id: w.workspace_id,
        at: base - i * 1000,
      })),
    });
    const { container } = await flushRender();

    await expandSettled();
    const rows = [...container.querySelectorAll("[data-settled-row]")];
    clickRow(rows[0], { ctrlKey: true });
    clickRow(rows[1], { ctrlKey: true });
    expect(
      container.querySelectorAll('[data-settled-row][data-selected="true"]'),
    ).toHaveLength(2);

    const header = screen.getByRole("button", { name: /^Settled \(/ });
    fireEvent.click(header);
    fireEvent.click(header);
    expect(
      container.querySelectorAll('[data-settled-row][data-selected="true"]'),
    ).toHaveLength(2);
  });
});

describe("SidebarInbox — forward navigation on park", () => {
  it.each([
    ["moves you to the next card when you settle the workspace you are viewing", "ws-2", "ws-1"],
    ["never navigates when you park a background workspace", "ws-1", null],
  ] as const)("%s", async (_label, viewing, expected) => {
    vi.useFakeTimers();
    try {
      workspaces = [
        makeWorkspace({ title: "Older" }),
        makeWorkspace({ title: "Newer" }),
      ];
      activeWorkspaceId = viewing;
      await renderInbox();

      fireEvent.click(screen.getByRole("button", { name: 'Settle "Newer"' }));
      await act(async () => {
        vi.advanceTimersByTime(250);
      });

      if (expected) expect(activateWorkspace).toHaveBeenCalledWith(expected);
      else expect(activateWorkspace).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

});

describe("sidebar-inbox pure helpers", () => {
  it("compareNewestFirst reverses the stored workspace order", () => {
    const rows = [
      { storedIndex: 0, id: "a" },
      { storedIndex: 1, id: "b" },
      { storedIndex: 2, id: "c" },
    ];
    expect([...rows].sort(compareNewestFirst).map((r) => r.id)).toEqual([
      "c",
      "b",
      "a",
    ]);
  });

  it("clampTimerDelay keeps setTimeout inside its signed 32-bit range", () => {
    expect(clampTimerDelay(5_000)).toBe(5_000);
    expect(clampTimerDelay(MAX_TIMER_DELAY_MS + 1)).toBe(MAX_TIMER_DELAY_MS);
    expect(clampTimerDelay(-10)).toBe(0);
    expect(clampTimerDelay(Number.NaN)).toBe(0);
    expect(clampTimerDelay(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it("effectiveActivityAt lets the backend stamp beat a stale client baseline", () => {
    const installedAt = 1_700_000_000_000;
    const realWorkMonthsAgo = installedAt - 60 * 86_400_000;
    expect(effectiveActivityAt(realWorkMonthsAgo, installedAt)).toBe(
      realWorkMonthsAgo,
    );
    expect(effectiveActivityAt(null, installedAt)).toBe(installedAt);
    expect(effectiveActivityAt(undefined, installedAt)).toBe(installedAt);
    expect(effectiveActivityAt(null, undefined)).toBeUndefined();
  });

  it("shouldAutoSettle mirrors server-side completion blockers and idle fallback", () => {
    const now = 10 * 86_400_000;
    const stale = now - 4 * 86_400_000;
    const fresh = now - 60_000;

    for (const prState of ["merged", "closed"] as const) {
      expect(shouldAutoSettle(prState, null, undefined, now, null)).toBe(true);
      expect(shouldAutoSettle(prState, "review", fresh, now, null)).toBe(true);
      expect(shouldAutoSettle(prState, "working", stale, now, 3)).toBe(false);
      expect(shouldAutoSettle(prState, "permission", stale, now, 3)).toBe(false);
    }

    expect(shouldAutoSettle("open", null, stale, now, 3)).toBe(true);
    expect(shouldAutoSettle("draft", "review", stale, now, 3)).toBe(true);
    expect(shouldAutoSettle("open", null, fresh, now, 3)).toBe(false);
    expect(shouldAutoSettle(null, null, undefined, now, 3)).toBe(false);
    expect(shouldAutoSettle(null, null, stale, now, null)).toBe(false);
  });

  it("shouldAutoSettle refuses to complete a workspace on a side-branch PR", () => {
    const now = 10 * 86_400_000;
    const stale = now - 4 * 86_400_000;
    const fresh = now - 60_000;

    for (const prState of ["merged", "closed"] as const) {
      expect(shouldAutoSettle(prState, null, fresh, now, 3, false)).toBe(false);
      expect(shouldAutoSettle(prState, "review", fresh, now, null, false)).toBe(
        false,
      );
      expect(shouldAutoSettle(prState, null, fresh, now, 3, true)).toBe(true);
      expect(shouldAutoSettle(prState, null, stale, now, 3, false)).toBe(true);
    }
  });

  it("isPrOnCurrentBranch treats an unknown head branch as the pre-field case", () => {
    expect(isPrOnCurrentBranch("fix-ui-borders", "fix-ui-borders")).toBe(true);
    expect(isPrOnCurrentBranch("appimage-child-env-hygiene", "fix-ui-borders")).toBe(
      false,
    );
    expect(isPrOnCurrentBranch(null, "fix-ui-borders")).toBe(true);
    expect(isPrOnCurrentBranch(undefined, "fix-ui-borders")).toBe(true);
  });

  it("isPrOnCurrentBranch keeps the association when the local branch is unknown", () => {
    // `git_branch_info` reports no branch on a detached HEAD — mid-rebase,
    // mid-bisect, `gh pr checkout` of a SHA — while the stored head branch
    // survives. Treating that unknown as a mismatch would flip `hasPr` off
    // and offer "Create PR" for a workspace that already has an open one,
    // for as long as the rebase ran. Missing information must never
    // un-associate a workspace from its own PR.
    expect(isPrOnCurrentBranch("fix-ui-borders", null)).toBe(true);
    expect(isPrOnCurrentBranch("fix-ui-borders", undefined)).toBe(true);
    expect(isPrOnCurrentBranch("fix-ui-borders", "")).toBe(true);
    expect(isPrOnCurrentBranch(null, null)).toBe(true);
    expect(isPrOnCurrentBranch("side-branch", "fix-ui-borders")).toBe(false);
  });

  it("nextWorkspaceAfterPark steps forward, wraps, and stays put for background parks", () => {
    const ids = ["a", "b", "c"];
    expect(nextWorkspaceAfterPark(["a"], "a", ids)).toBe("b");
    expect(nextWorkspaceAfterPark(["c"], "c", ids)).toBe("a");
    expect(nextWorkspaceAfterPark(["b"], "a", ids)).toBeNull();
    expect(nextWorkspaceAfterPark(["a", "b"], "a", ids)).toBe("c");
    expect(nextWorkspaceAfterPark(["a", "b", "c"], "a", ids)).toBeNull();
    expect(nextWorkspaceAfterPark(["a"], "a", ["a"])).toBeNull();
  });

  it("isWorkspaceUnread derives from the two backend stamps", () => {
    expect(isWorkspaceUnread(null, null)).toBe(false);
    expect(isWorkspaceUnread(100, null)).toBe(true);
    expect(isWorkspaceUnread(100, 50)).toBe(true);
    expect(isWorkspaceUnread(100, 100)).toBe(false);
    expect(isWorkspaceUnread(100, 150)).toBe(false);
    expect(isWorkspaceUnread(100, 150, true)).toBe(true);
    expect(isWorkspaceUnread(null, null, true)).toBe(true);
  });

  it("selectRange spans only the rows that are actually rendered", () => {
    const rendered = ["a", "b", "c", "d"];
    expect(selectRange(rendered, "b", "d")).toEqual(["b", "c", "d"]);
    expect(selectRange(rendered, "d", "b")).toEqual(["b", "c", "d"]);
    expect(selectRange(rendered, "hidden-1", "c")).toEqual(["c"]);
    expect(selectRange(rendered, "a", "hidden-1")).toEqual([]);
  });

  it("isWrappingUp demotes only an open, idle, already-read PR", () => {
    const prStates = ["open", "merged", "closed", "draft", null] as const;
    const statuses = [null, "working", "permission", "review"] as const;
    for (const prState of prStates) {
      for (const status of statuses) {
        for (const unread of [false, true]) {
          expect(isWrappingUp(prState, status, unread)).toBe(
            prState === "open" && status === null && !unread,
          );
        }
      }
    }
    expect(isWrappingUp("open", null, false, false)).toBe(false);
  });

  it("isSnoozeable withholds the gesture from live and blocked agents", () => {
    expect(isSnoozeable(null)).toBe(true);
    expect(isSnoozeable("review")).toBe(true);
    expect(isSnoozeable("working")).toBe(false);
    expect(isSnoozeable("permission")).toBe(false);
  });
});

describe("SidebarInbox — unread + woke markers", () => {
  it("marks a card unread when the agent worked since your last visit", async () => {
    const base = Date.now();
    workspaces = [
      makeWorkspace({
        title: "New output",
        last_active_at: base - 60_000,
        last_visited_at: base - 600_000,
      }),
      makeWorkspace({
        title: "Already read",
        last_active_at: base - 600_000,
        last_visited_at: base - 60_000,
      }),
      makeWorkspace({ title: "Never ran" }),
    ];
    await flushRender();

    const cardFor = (title: string) =>
      screen.getByText(title).closest("[data-inbox-card]");
    expect(cardFor("New output")).toHaveAttribute("data-unread", "true");
    expect(cardFor("Already read")).not.toHaveAttribute("data-unread");
    expect(cardFor("Never ran")).not.toHaveAttribute("data-unread");
  });

  it("never marks the workspace you are looking at as unread", async () => {
    const base = Date.now();
    workspaces = [
      makeWorkspace({
        title: "Open right now",
        last_active_at: base,
        last_visited_at: base - 600_000,
      }),
    ];
    activeWorkspaceId = "ws-1";
    await flushRender();

    expect(
      screen.getByText("Open right now").closest("[data-inbox-card]"),
    ).not.toHaveAttribute("data-unread");
  });

  it("restores Done when a completed workspace is marked unread", async () => {
    workspaces = [
      makeWorkspace({
        title: "Completed result",
        surfaces: surfaceWithPane("p1"),
      }),
      makeWorkspace({ title: "Current work" }),
    ];
    activeWorkspaceId = "ws-2";
    paneStatuses = { p1: "review" };
    const { container, rerender } = await flushRender();

    const completedCard = () =>
      container.querySelector('[data-inbox-card="ws-1"]') as HTMLElement;
    expect(
      within(completedCard()).getByText("Done"),
    ).toBeInTheDocument();

    activeWorkspaceId = "ws-1";
    paneStatuses = {};
    await rerenderInbox(rerender);
    expect(
      within(completedCard()).queryByText("Done"),
    ).not.toBeInTheDocument();

    activeWorkspaceId = "ws-2";
    await rerenderInbox(rerender);
    fireEvent.contextMenu(completedCard());
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Mark unread" }),
    );

    expect(completedCard()).toHaveAttribute("data-unread", "true");
    expect(
      within(completedCard()).getByText("Done"),
    ).toBeInTheDocument();

    paneStatuses = { p1: "working" };
    await rerenderInbox(rerender);
    expect(within(completedCard()).getByText("Working")).toBeInTheDocument();
    expect(
      within(completedCard()).queryByText("Done"),
    ).not.toBeInTheDocument();

    paneStatuses = {};
    await rerenderInbox(rerender);
    expect(
      within(completedCard()).queryByText("Done"),
    ).not.toBeInTheDocument();
  });

  it("badges a card that woke from its snooze and clears it on visit", async () => {
    const base = Date.now();
    persistInbox({ snoozed: [{ id: "ws-1", at: base - 1000, until: base - 1 }] });
    workspaces = [makeWorkspace({ title: "Back again" })];
    const { rerender } = await flushRender();

    expect(
      screen.getByLabelText('"Back again" woke from snooze'),
    ).toBeInTheDocument();

    activeWorkspaceId = "ws-1";
    await rerenderInbox(rerender);
    expect(
      screen.queryByLabelText('"Back again" woke from snooze'),
    ).not.toBeInTheDocument();
  });

  it("suppresses the woke badge on a pinned card, whose snooze still expires", async () => {
    const base = Date.now();
    persistInbox({ snoozed: [{ id: "ws-1", at: base - 1000, until: base - 1 }] });
    workspaces = [makeWorkspace({ title: "Pinned sleeper", pinned_at: 100 })];
    const { container } = await flushRender();

    expect(
      screen.queryByLabelText('"Pinned sleeper" woke from snooze'),
    ).not.toBeInTheDocument();
    expect(useSidebarInboxStore.getState().snoozed).toEqual([]);
    expect(container.querySelector('[data-inbox-card="ws-1"]')).not.toBeNull();
  });
});

describe("SidebarInbox — bulk actions across cards", () => {
  it("ctrl-clicking cards builds a selection the right-click menu acts on", async () => {
    workspaces = [
      makeWorkspace({ title: "One" }),
      makeWorkspace({ title: "Two" }),
      makeWorkspace({ title: "Three" }),
    ];
    const { container } = await flushRender();

    const cards = [...container.querySelectorAll("[data-inbox-card]")];
    fireEvent.click(cards[0], { ctrlKey: true });
    fireEvent.click(cards[1], { ctrlKey: true });

    fireEvent.contextMenu(cards[1]);
    expect(await screen.findByText("Settle (2)")).toBeInTheDocument();
    expect(screen.queryByText("Rename workspace")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Settle (2)"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      useSidebarInboxStore.getState().settled.map((e) => e.id).sort(),
    ).toEqual(["ws-2", "ws-3"]);
  });

  it("exempts pinned cards from a mixed bulk park operation", async () => {
    workspaces = [
      makeWorkspace({ title: "Pinned", pinned_at: Date.now() }),
      makeWorkspace({ title: "Park me" }),
    ];
    const { container } = await flushRender();

    const cards = [...container.querySelectorAll("[data-inbox-card]")];
    fireEvent.click(cards[0], { ctrlKey: true });
    fireEvent.click(cards[1], { ctrlKey: true });
    fireEvent.contextMenu(cards[0]);

    expect(await screen.findByText("Settle (1)")).toBeInTheDocument();
    expect(screen.queryByText("Settle (2)")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Settle (1)"));
    await act(async () => {
      await Promise.resolve();
    });

    expect(useSidebarInboxStore.getState().settled.map((entry) => entry.id)).toEqual([
      "ws-2",
    ]);
    expect(container.querySelector('[data-inbox-card="ws-1"]')).not.toBeNull();
  });

  it("exempts pinned cards from a mixed bulk snooze", async () => {
    workspaces = [
      makeWorkspace({ title: "Pinned", pinned_at: Date.now() }),
      makeWorkspace({ title: "Snooze me" }),
    ];
    const { container } = await flushRender();

    const cards = [...container.querySelectorAll("[data-inbox-card]")];
    fireEvent.click(cards[0], { ctrlKey: true });
    fireEvent.click(cards[1], { ctrlKey: true });
    fireEvent.contextMenu(cards[0]);

    expect(await screen.findByText("Snooze (1)")).toBeInTheDocument();
    expect(screen.queryByText("Snooze (2)")).not.toBeInTheDocument();

    await userEvent.hover(screen.getByText("Snooze (1)"));
    await userEvent.click(await screen.findByText("In 1 hour"));
    await act(async () => {
      await Promise.resolve();
    });

    expect(useSidebarInboxStore.getState().snoozed.map((e) => e.id)).toEqual([
      "ws-2",
    ]);
    expect(container.querySelector('[data-inbox-card="ws-1"]')).not.toBeNull();
  });

  it("bulk-snoozes a selection when every workspace can take it", async () => {
    workspaces = [
      makeWorkspace({ title: "One" }),
      makeWorkspace({ title: "Two" }),
    ];
    const { container } = await flushRender();

    const cards = [...container.querySelectorAll("[data-inbox-card]")];
    fireEvent.click(cards[0], { ctrlKey: true });
    fireEvent.click(cards[1], { ctrlKey: true });
    fireEvent.contextMenu(cards[0]);

    await userEvent.hover(await screen.findByText("Snooze (2)"));
    await userEvent.click(await screen.findByText("In 1 hour"));
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      useSidebarInboxStore.getState().snoozed.map((e) => e.id).sort(),
    ).toEqual(["ws-1", "ws-2"]);
  });

  it.each(["working", "permission"] as const)(
    "withholds bulk Settle and Snooze when a selected workspace is %s",
    async (status) => {
      workspaces = [
        makeWorkspace({ title: "Idle one" }),
        makeWorkspace({ title: "Busy one", surfaces: surfaceWithPane("p1") }),
      ];
      paneStatuses = { p1: status };
      const { container } = await flushRender();

      const cards = [...container.querySelectorAll("[data-inbox-card]")];
      fireEvent.click(cards[0], { ctrlKey: true });
      fireEvent.click(cards[1], { ctrlKey: true });
      fireEvent.contextMenu(cards[0]);

      expect(
        await screen.findByText(
          "Selection includes working or blocked workspaces",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText("Settle (2)")).not.toBeInTheDocument();
      expect(screen.queryByText("Snooze (2)")).not.toBeInTheDocument();
      expect(useSidebarInboxStore.getState().settled).toEqual([]);
    },
  );

});

describe("SidebarInbox — running-process indicator", () => {
  function port(overrides: Partial<PortInfoSnapshot>): PortInfoSnapshot {
    return {
      port: 3000,
      pid: 42,
      process_name: "node",
      workspace_id: null,
      label: null,
      source: null,
      ...overrides,
    };
  }

  it("marks only the workspace the port scan attributed a listener to", async () => {
    const ws = makeWorkspace({ title: "Has a dev server" });
    workspaces = [ws, makeWorkspace({ title: "Quiet one" })];
    detectedPorts = [
      port({ port: 5173, workspace_id: ws.workspace_id }),
      port({ port: 8080, workspace_id: null }),
    ];
    await flushRender();

    expect(
      screen.getByRole("img", { name: "Long-running process on :5173" }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("img", { name: /Long-running process/ })).toHaveLength(
      1,
    );
  });

  it("names one stable port when a workspace holds several", async () => {
    const ws = makeWorkspace({ title: "Busy" });
    workspaces = [ws];
    detectedPorts = [
      port({ port: 5173, workspace_id: ws.workspace_id }),
      port({ port: 3000, workspace_id: ws.workspace_id }),
    ];
    await flushRender();

    expect(
      screen.getByRole("img", { name: "Long-running process on :3000" }),
    ).toBeInTheDocument();
  });

  it("reserves one trailing column for every card, indicator or not", async () => {
    const ws = makeWorkspace({ title: "Serving" });
    workspaces = [ws, makeWorkspace({ title: "Not serving" })];
    detectedPorts = [port({ port: 4173, workspace_id: ws.workspace_id })];
    const { container } = await flushRender();

    const widths = [...container.querySelectorAll("[data-meta-line]")].map(
      (line) =>
        (line.lastElementChild as HTMLElement | null)?.style.minWidth ?? "",
    );
    expect(widths).toEqual([
      `${META_CLUSTER_MIN_WIDTH}px`,
      `${META_CLUSTER_MIN_WIDTH}px`,
    ]);
  });
});

describe("SidebarInbox — new workspace arrival", () => {
  afterEach(() => {
    useChatDraftStore.setState({
      draftsById: {},
      activeDraftId: null,
      activeHomeDraftId: null,
      projectDraftIdByPath: {},
    });
  });

  function sendFirstPrompt(text: string) {
    const draft = useChatDraftStore
      .getState()
      .getOrCreateProjectDraft("/home/u/projects/myapp");
    act(() => {
      useAgentChatStore.getState().ensureThread(draft.threadId);
      useAgentChatStore.getState().appendUserMessage(draft.threadId, text);
      useChatDraftStore.getState().markPromoting(draft.draftId);
    });
    return draft;
  }

  it("does not mistake late hosted hydration for a first send in this session", async () => {
    workspaces = [makeWorkspace({ title: "Existing" })];
    const base = useChatDraftStore.getState().getOrCreateHomeDraft();
    useChatDraftStore.setState({ draftsById: {}, activeHomeDraftId: null });
    const { container, rerender } = await flushRender();
    act(() => useChatDraftStore.setState({
      draftsById: { [base.draftId]: { ...base, promoting: true } },
      activeHomeDraftId: base.draftId,
    }));
    await rerenderInbox(rerender);
    expect(container.querySelector("[data-creating-card]")).toBeNull();
  });

  it("holds a creating card for a first send, then hands off to the real card", async () => {
    workspaces = [makeWorkspace({ title: "Existing" })];
    const { container, rerender } = await flushRender();
    const existing = () =>
      container.querySelector('[data-inbox-card="ws-1"]') as HTMLElement;
    expect(existing().closest(".card-in, .rise-in")).toBeNull();

    const draft = sendFirstPrompt("Add a dark mode toggle\nwith tests");
    await rerenderInbox(rerender);

    const creating = container.querySelector("[data-creating-card]") as HTMLElement;
    expect(creating).not.toBeNull();
    expect(creating.className).toContain("card-in");
    expect(creating).toHaveTextContent("Add a dark mode toggle");
    expect(creating).not.toHaveTextContent("with tests");
    expect(creating).toHaveTextContent("Creating");
    expect(creating).toHaveTextContent("Creating worktree…");
    expect(creating.compareDocumentPosition(existing())).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );

    workspaces = [
      ...workspaces,
      makeWorkspace({ title: "add-dark-mode-toggle", surfaces: surfaceWithPane("p-new") }),
    ];
    await rerenderInbox(rerender);

    expect(container.querySelector("[data-creating-card]")).toBeNull();
    const card = container.querySelector('[data-inbox-card="ws-2"]') as HTMLElement;
    expect(cardOrder(container)).toEqual(["ws-2", "ws-1"]);
    expect(card.closest(".rise-in")).not.toBeNull();
    expect(card.closest(".card-in")).toBeNull();
    expect(card).toHaveTextContent("Starting");
    expect(existing()).not.toHaveTextContent("Starting");

    act(() => {
      useChatDraftStore.getState().markMaterialized(draft.draftId, {
        workspaceId: "ws-2",
        paneId: "p-new",
        threadId: draft.threadId,
      });
    });
    paneStatuses = { "p-new": "working" };
    await rerenderInbox(rerender);
    expect(card).toHaveTextContent("Working");
    expect(card).not.toHaveTextContent("Starting");
  });

  it("grows a row open for a workspace that appears with no send in flight", async () => {
    workspaces = [makeWorkspace({ title: "Existing" })];
    const { container, rerender } = await flushRender();
    workspaces = [...workspaces, makeWorkspace({ title: "From the CLI" })];
    await rerenderInbox(rerender);

    const card = container.querySelector('[data-inbox-card="ws-2"]') as HTMLElement;
    expect(card.closest(".card-in")).not.toBeNull();
    expect(card).not.toHaveTextContent("Starting");
    expect(container.querySelector("[data-creating-card]")).toBeNull();
  });

  it("gives an existing-workspace send no stand-in — nothing is being created", async () => {
    workspaces = [makeWorkspace({ title: "Existing" })];
    const { container, rerender } = await flushRender();
    const base = useChatDraftStore
      .getState()
      .getOrCreateProjectDraft("/home/u/projects/myapp");
    act(() => {
      useChatDraftStore.setState((st) => ({
        draftsById: {
          ...st.draftsById,
          [base.draftId]: {
            ...base,
            target: { kind: "existing_workspace", workspaceId: "ws-1" },
          },
        },
      }));
      useChatDraftStore.getState().markPromoting(base.draftId);
    });
    await rerenderInbox(rerender);
    expect(container.querySelector("[data-creating-card]")).toBeNull();
  });
});

describe("SidebarInbox — follow-up children", () => {
  it("folds a child into its parent's card, and its row opens the child", async () => {
    const parent = makeWorkspace({ title: "Optimize CI" });
    const child = makeWorkspace({
      title: "Add CI path filters",
      parent_workspace_id: parent.workspace_id,
      surfaces: surfaceWithPane("p-child"),
    });
    workspaces = [parent, child];
    paneStatuses = { "p-child": "review" };
    const { container } = await flushRender();

    expect(
      container.querySelector(`[data-inbox-card="${child.workspace_id}"]`),
    ).toBeNull();
    const parentCard = container.querySelector(
      `[data-inbox-card="${parent.workspace_id}"]`,
    ) as HTMLElement;
    const chip = within(parentCard).getByRole("button", {
      name: /1 delegated · 1 done/,
    });
    expect(chip).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelector("[data-delegated-list]")).toBeNull();

    fireEvent.click(chip);
    expect(chip).toHaveAttribute("aria-expanded", "true");
    expect(activateWorkspace).not.toHaveBeenCalled();
    const row = screen.getByRole("button", { name: /Add CI path filters/ });
    expect(row).toHaveTextContent("Done");

    fireEvent.click(row);
    await act(async () => {
      await Promise.resolve();
    });
    expect(activateWorkspace).toHaveBeenCalledWith(child.workspace_id);
    expect(activateWorkspace).not.toHaveBeenCalledWith(parent.workspace_id);
  });

  it("brings a child that needs you out as its own card, linked to its parent", async () => {
    const parent = makeWorkspace({ title: "sidebar-view-toggle" });
    const child = makeWorkspace({
      title: "Nest delegated chats",
      parent_workspace_id: parent.workspace_id,
      surfaces: surfaceWithPane("p-child"),
    });
    workspaces = [parent, child];
    paneStatuses = { "p-child": "permission" };
    const { container } = await flushRender();

    const childCard = container.querySelector(
      `[data-inbox-card="${child.workspace_id}"]`,
    ) as HTMLElement;
    expect(childCard).not.toBeNull();
    const link = within(childCard).getByRole("button", {
      name: "Open parent workspace sidebar-view-toggle",
    });
    expect(childCard).toHaveTextContent("from");

    fireEvent.click(link);
    await act(async () => {
      await Promise.resolve();
    });
    expect(activateWorkspace).toHaveBeenCalledWith(parent.workspace_id);
    expect(activateWorkspace).not.toHaveBeenCalledWith(child.workspace_id);

    const parentCard = container.querySelector(
      `[data-inbox-card="${parent.workspace_id}"]`,
    ) as HTMLElement;
    expect(parentCard.querySelector("[data-parent-link]")).toBeNull();
    within(parentCard).getByRole("button", {
      name: /1 delegated · 1 needs you/,
    });
  });

  it("brings a child with an unanswered question out without a status change", async () => {
    const parent = makeWorkspace({ title: "Optimize CI" });
    const child = makeWorkspace({
      title: "Add CI path filters",
      parent_workspace_id: parent.workspace_id,
      surfaces: surfaceWithPane("p-child"),
    });
    workspaces = [parent, child];
    paneStatuses = { "p-child": "working" };
    const { container, rerender } = await flushRender();
    expect(
      container.querySelector(`[data-inbox-card="${child.workspace_id}"]`),
    ).toBeNull();

    act(() => {
      useQuestionAttention.setState({
        revision: 1,
        workspaces: { [child.workspace_id]: 1 },
      });
    });
    await rerenderInbox(rerender);
    const childCard = container.querySelector(
      `[data-inbox-card="${child.workspace_id}"]`,
    ) as HTMLElement;
    expect(childCard).not.toBeNull();
    within(childCard).getByLabelText("1 unanswered agent question");
    const parentCard = container.querySelector(
      `[data-inbox-card="${parent.workspace_id}"]`,
    ) as HTMLElement;
    within(parentCard).getByRole("button", {
      name: /1 delegated · 1 needs you/,
    });
  });

  it("offers no parent actions from a child's row", async () => {
    const parent = makeWorkspace({ title: "Optimize CI" });
    const other = makeWorkspace({ title: "Other work" });
    const child = makeWorkspace({
      title: "Add CI path filters",
      parent_workspace_id: parent.workspace_id,
    });
    workspaces = [parent, other, child];
    const { container } = await flushRender();
    const parentCard = container.querySelector(
      `[data-inbox-card="${parent.workspace_id}"]`,
    ) as HTMLElement;
    const otherCard = container.querySelector(
      `[data-inbox-card="${other.workspace_id}"]`,
    ) as HTMLElement;
    fireEvent.click(parentCard, { ctrlKey: true });
    fireEvent.click(otherCard, { ctrlKey: true });
    fireEvent.click(
      within(parentCard).getByRole("button", { name: /1 delegated/ }),
    );
    const row = screen.getByRole("button", { name: /Add CI path filters/ });
    fireEvent.contextMenu(row);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByText("Pin workspace")).toBeNull();
    expect(screen.queryByText(/^Settle \(/)).toBeNull();
  });

  it("clears a multi-selection when a child's row opens it", async () => {
    const parent = makeWorkspace({ title: "Optimize CI" });
    const other = makeWorkspace({ title: "Other work" });
    const child = makeWorkspace({
      title: "Add CI path filters",
      parent_workspace_id: parent.workspace_id,
    });
    workspaces = [parent, other, child];
    const { container } = await flushRender();
    const parentCard = container.querySelector(
      `[data-inbox-card="${parent.workspace_id}"]`,
    ) as HTMLElement;
    const otherCard = container.querySelector(
      `[data-inbox-card="${other.workspace_id}"]`,
    ) as HTMLElement;
    fireEvent.click(parentCard, { ctrlKey: true });
    fireEvent.click(otherCard, { ctrlKey: true });
    expect(container.querySelectorAll("[data-selected]")).toHaveLength(2);

    fireEvent.click(
      within(parentCard).getByRole("button", { name: /1 delegated/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Add CI path filters/ }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelectorAll("[data-selected]")).toHaveLength(0);
    expect(activateWorkspace).toHaveBeenCalledWith(child.workspace_id);
  });

  it("shows the open child as its own card", async () => {
    const parent = makeWorkspace({ title: "Optimize CI" });
    const child = makeWorkspace({
      title: "Add CI path filters",
      parent_workspace_id: parent.workspace_id,
    });
    workspaces = [parent, child];
    activeWorkspaceId = child.workspace_id;
    const { container } = await flushRender();
    expect(
      container.querySelector(`[data-inbox-card="${child.workspace_id}"]`),
    ).not.toBeNull();
  });

  it("keeps a child as its own card when the parent is settled", async () => {
    const parent = makeWorkspace({ title: "Optimize CI" });
    const child = makeWorkspace({
      title: "Add CI path filters",
      parent_workspace_id: parent.workspace_id,
    });
    workspaces = [parent, child];
    persistedSettled = JSON.stringify([{ id: parent.workspace_id, at: Date.now() }]);
    const { container } = await flushRender();
    expect(
      container.querySelector(`[data-inbox-card="${child.workspace_id}"]`),
    ).not.toBeNull();
    expect(container.querySelector("[data-delegated-chip]")).toBeNull();
  });

  it("omits the link when the parent workspace is gone", async () => {
    const child = makeWorkspace({
      title: "Orphan follow-up",
      parent_workspace_id: "ws-missing",
    });
    workspaces = [child];
    const { container } = await flushRender();
    expect(container.querySelector("[data-parent-link]")).toBeNull();
    expect(
      container.querySelector(`[data-inbox-card="${child.workspace_id}"]`),
    ).not.toBeNull();
  });
});

describe("Activity drag commits", () => {
  it("cancels on blur without sending Escape to the app's window shortcuts", async () => {
    workspaces = [makeWorkspace({ title: "Cancel me" })];
    await renderInbox();
    const escape = vi.fn();
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") escape(); };
    window.addEventListener("keydown", onKey);
    try {
      screen.getByRole("button", { name: 'Move "Cancel me"' }).focus();
      await userEvent.keyboard("[Space][ArrowUp]");
      fireEvent.blur(window);
      expect(escape).not.toHaveBeenCalled();
      expect(document.querySelector("[data-inbox-drag-list].inbox-dragging")).toBeNull();
      expect(setWorkspacePinned).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", onKey);
    }
  });

  it("opens Wrapping up honestly during preview and transfers keyboard focus after unpinning", async () => {
    const base = Date.now();
    workspaces = [
      makeWorkspace({ title: "Ready pin", pinned_at: 1, worktree_path: "/wt/a", pr_number: 12, pr_state: "OPEN", last_active_at: base - 4 * 86_400_000, last_visited_at: base - 60_000 }),
      makeWorkspace({ title: "Already wrapping", worktree_path: "/wt/b", pr_number: 13, pr_state: "OPEN", last_active_at: base - 600_000, last_visited_at: base - 60_000 }),
    ];
    const { container, rerender } = await renderInbox();
    fireEvent.click(screen.getByRole("button", { name: "Wrapping up (1)" }));
    screen.getByRole("button", { name: 'Move "Ready pin"' }).focus();
    await userEvent.keyboard("[Space][ArrowDown]");
    expect(screen.getByRole("button", { name: "Wrapping up (2)" })).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector("[data-inbox-wrapping-preview]")).not.toBeNull();
    expect(screen.queryByText("Drop here to keep active")).toBeNull();
    await userEvent.keyboard("[Enter]");
    await vi.waitFor(() => expect(document.activeElement).toBe(container.querySelector('[data-inbox-card="ws-1"]')));
    expect(container.querySelector('[data-inbox-drag-list] [data-inbox-card="ws-1"]')).toBeNull();
    expect(setWorkspacePinned).toHaveBeenCalledWith("ws-1", false);
    expect(useSidebarInboxStore.getState().keepActive["ws-1"]).toBe("wrapping");
    workspaces = workspaces.map((workspace) => workspace.workspace_id === "ws-1"
      ? { ...workspace, pinned_at: null, pr_state: "MERGED" } : workspace);
    await rerenderInbox(rerender);
    expect(useSidebarInboxStore.getState().settled.map((entry) => entry.id)).toContain("ws-1");
  });

  it("returns from Wrapping up to Pinned with one ArrowUp even after repeated ArrowDown", async () => {
    workspaces = [
      makeWorkspace({ title: "Ready pin", pinned_at: 1, worktree_path: "/wt/a", pr_number: 12, pr_state: "OPEN" }),
      makeWorkspace({ title: "Active A" }), makeWorkspace({ title: "Active B" }),
    ];
    const { container } = await renderInbox();
    screen.getByRole("button", { name: 'Move "Ready pin"' }).focus();
    await userEvent.keyboard("[Space][ArrowDown][ArrowDown][ArrowDown][ArrowUp]");
    expect(container.querySelector("[data-inbox-wrapping-preview]")).toBeNull();
    await userEvent.keyboard("[Enter]");
    expect(setWorkspacePinned).not.toHaveBeenCalled();
  });

  it("restores keyboard focus if a Wrapping up save is rejected", async () => {
    workspaces = [makeWorkspace({ title: "Rejected pin", pinned_at: 1, worktree_path: "/wt/a", pr_number: 12, pr_state: "OPEN" })];
    const { container } = await renderInbox();
    let rejectPin = (_error: Error) => {};
    vi.mocked(setWorkspacePinned).mockReturnValueOnce(new Promise<void>((_resolve, reject) => { rejectPin = reject; }));
    screen.getByRole("button", { name: 'Move "Rejected pin"' }).focus();
    await userEvent.keyboard("[Space][ArrowDown][Enter]");
    await vi.waitFor(() => expect(document.activeElement).toBe(container.querySelector('[data-parked-shelves] [data-inbox-card="ws-1"]')));
    await act(async () => { rejectPin(new Error("offline")); });
    await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: 'Move "Rejected pin"' })));
    expect(container.querySelector('[data-inbox-sortable="ws-1"] [aria-label="Pinned workspace"]')).not.toBeNull();
  });

  it("honors an optimistic pin during the lifecycle sweep", async () => {
    workspaces = [makeWorkspace({ title: "Pin before sweep" })];
    const { rerender } = await renderInbox();
    let finishPin = () => {};
    vi.mocked(setWorkspacePinned).mockReturnValueOnce(new Promise<void>((resolve) => { finishPin = resolve; }));
    let drop!: Promise<void>;
    await act(async () => {
      drop = useSidebarInboxStore.getState().applyDrop({ id: "ws-1", pinned: true, order: ["ws-1"], destination: "pinned" }, false);
    });
    workspaces = workspaces.map((workspace) => ({ ...workspace, worktree_path: "/wt/a", pr_number: 12, pr_state: "MERGED" }));
    await rerenderInbox(rerender);
    expect(useSidebarInboxStore.getState().settled).toEqual([]);
    await act(async () => { finishPin(); await drop; });
  });

  it("pins the first card with the keyboard, retains its handle, and cancels a subsequent unpin", async () => {
    workspaces = [makeWorkspace({ title: "Keyboard work" })];
    const { container } = await renderInbox();
    const handle = screen.getByRole("button", { name: 'Move "Keyboard work"' });
    handle.focus();
    await userEvent.keyboard("[Space]");
    await userEvent.keyboard("[ArrowUp]");
    await userEvent.keyboard("[Enter]");
    expect(setWorkspacePinned).toHaveBeenCalledWith("ws-1", true);
    expect(screen.getByRole("button", { name: 'Move "Keyboard work"' })).toBe(handle);
    expect(document.activeElement).toBe(handle);
    expect(container.querySelector('[aria-label="Pinned workspace"]')).not.toBeNull();
    vi.mocked(setWorkspacePinned).mockClear();
    await userEvent.keyboard("[Space]");
    await userEvent.keyboard("[ArrowDown]");
    await userEvent.keyboard("[Escape]");
    expect(setWorkspacePinned).not.toHaveBeenCalled();
    expect(container.querySelector('[aria-label="Pinned workspace"]')).not.toBeNull();
  });

  it("hydrates presentation ranks without changing the underlying workspace array", async () => {
    workspaces = [makeWorkspace({ title: "Old pin", pinned_at: 1 }), makeWorkspace({ title: "Active" }), makeWorkspace({ title: "New pin", pinned_at: 2 })];
    persistedSettled = JSON.stringify({ order: ["ws-1", "ws-2", "ws-3"] });
    const { container } = await renderInbox();
    expect([...container.querySelectorAll("[data-inbox-card]")].map((card) => card.getAttribute("data-inbox-card"))).toEqual(["ws-1", "ws-3", "ws-2"]);
    expect(workspaces.map((workspace) => workspace.workspace_id)).toEqual(["ws-1", "ws-2", "ws-3"]);
  });

  it("preserves the mounted card and keyboard focus when pinning and unpinning", async () => {
    workspaces = [makeWorkspace({ title: "Move me" }), makeWorkspace({ title: "Pinned", pinned_at: 1 })];
    const { container } = await renderInbox();
    const card = container.querySelector<HTMLElement>('[data-inbox-card="ws-1"]')!;
    card.focus();
    await act(async () => {
      await useSidebarInboxStore.getState().applyDrop({ id: "ws-1", pinned: true, order: ["ws-1", "ws-2"], destination: "pinned" }, false);
    });
    expect(container.querySelector('[data-inbox-card="ws-1"]')).toBe(card);
    expect(document.activeElement).toBe(card);
    await act(async () => {
      await useSidebarInboxStore.getState().applyDrop({ id: "ws-1", pinned: false, order: ["ws-2", "ws-1"], destination: "active" }, true);
    });
    expect(container.querySelector('[data-inbox-card="ws-1"]')).toBe(card);
    expect(document.activeElement).toBe(card);
  });

  it("rolls back rejected pinning and restores its original position", async () => {
    workspaces = [makeWorkspace({ title: "Stay active" }), makeWorkspace({ title: "Pin", pinned_at: 1 })];
    const { container } = await renderInbox();
    vi.mocked(setWorkspacePinned).mockRejectedValueOnce(new Error("offline"));
    await act(async () => {
      await expect(useSidebarInboxStore.getState().applyDrop({ id: "ws-1", pinned: true, order: ["ws-1", "ws-2"], destination: "pinned" }, false)).rejects.toThrow("offline");
    });
    expect([...container.querySelectorAll("[data-inbox-card]")].map((card) => card.getAttribute("data-inbox-card"))).toEqual(["ws-2", "ws-1"]);
    expect(useSidebarInboxStore.getState().pinOverrides).toEqual({});
  });

  it("keeps a previously settled stale card Active after an explicit unpin drop", async () => {
    const stale = Date.now() - 30 * 86400_000;
    workspaces = [makeWorkspace({ title: "Keep visible", pinned_at: 1, last_active_at: stale, last_visited_at: Date.now() })];
    persistedSettled = JSON.stringify({ settled: [{ id: "ws-1", at: stale }], activity: { "ws-1": stale } });
    const { container, rerender } = await renderInbox();
    await act(async () => {
      await useSidebarInboxStore.getState().applyDrop({ id: "ws-1", pinned: false, order: ["ws-1"], destination: "active" }, true);
    });
    workspaces = workspaces.map((workspace) => ({ ...workspace, pinned_at: null }));
    await rerenderInbox(rerender);
    expect(container.querySelector('[data-inbox-card="ws-1"]')).not.toBeNull();
    expect(useSidebarInboxStore.getState().keepActive["ws-1"]).toBe(true);
    expect(useSidebarInboxStore.getState().settled).toEqual([]);
  });
});
