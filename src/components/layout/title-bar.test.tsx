/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { geometryFingerprint } from "@/lib/geometry-fingerprint";
import { registry } from "@/contrib/registry";
import { TITLEBAR_ACTIONS_AREA } from "@/sdk/areas";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type {
  PresetStoreSnapshot,
  TerminalPreset,
  WorkspaceSnapshot,
  WorkspaceType,
} from "@/tauri/types";

const state = {
  enableAgentChat: false,
  enableLazy: false,
  activeDraftId: null as string | null,
  workspaceId: "ws-1" as string | null,
  workspaceType: "standard" as WorkspaceType | null,
  rightPanelTab: null as "files" | null,
  rightPanelRowWidth: 0,
  rightPanelMaximized: false,
  showAutomations: false,
  setRightPanelTab: vi.fn(),
  collapseRightPanel: vi.fn(),
  toggleMaximized: vi.fn(),
};

// Heavy / GUI-only children → sentinels.
vi.mock("./title-bar-tabs", () => ({
  TitleBarTabs: () => <div data-testid="titlebar-tabs" />,
  TitleBarHeading: ({ projectName }: { projectName: string | null }) => (
    <div data-testid="titlebar-heading">{projectName}</div>
  ),
}));
vi.mock("./run-button", async () => {
  const { useState } = await import("react");
  let mounts = 0;
  return {
    // `data-mount` changes only when the component is mounted afresh, the
    // way the real one loses its open form and draft.
    RunButton: ({ variant }: { variant?: string }) => {
      const [mount] = useState(() => ++mounts);
      return <div data-testid="titlebar-run" data-variant={variant} data-mount={mount} />;
    },
  };
});
vi.mock("./agent-launcher", () => ({
  AgentLauncher: () => <div data-testid="agent-launcher" />,
  DraftAgentLauncher: () => <div data-testid="draft-agent-launcher" />,
}));
vi.mock("./workspace-details/workspace-details-panel", () => ({
  WorkspaceDetailsHost: (props: { columnWidth: number; rightInset: number; edgeGap: number }) => (
    <div
      data-testid="workspace-details-host"
      data-column-width={props.columnWidth}
      data-right-inset={props.rightInset}
      data-edge-gap={props.edgeGap}
    />
  ),
  WorkspaceDetailsToggle: () => (
    <button
      type="button"
      aria-label="Workspace details"
      data-testid="workspace-details-toggle"
    />
  ),
}));
vi.mock("./resource-monitor", () => ({
  ResourceMonitor: ({ variant }: { variant?: string }) => (
    <div data-testid="resource-monitor" data-variant={variant ?? "ghost"} />
  ),
}));
vi.mock("./window-chrome", () => ({
  WindowControls: () => <div data-testid="window-controls" />,
}));

const chatPreset: TerminalPreset = {
  id: "builtin-chat-agent",
  name: "Chat Agent",
  description: null,
  commands: [],
  working_directory: null,
  launch_mode: "new_tab",
  icon: "chat-agent",
  pinned: true,
  is_builtin: true,
  auto_run_on_workspace: false,
  auto_run_on_new_tab: false,
  kind: "chat_agent",
  launch_config: null,
};

const pinnedCliPreset: TerminalPreset = {
  id: "cli-claude",
  name: "Claude Code",
  description: null,
  commands: ["claude"],
  working_directory: null,
  launch_mode: "new_tab",
  icon: "claude",
  pinned: true,
  is_builtin: true,
  auto_run_on_workspace: false,
  auto_run_on_new_tab: false,
  kind: "cli",
  launch_config: null,
};

const chatPresetSnapshot: PresetStoreSnapshot = {
  bar_visible: true,
  default_preset_id: null,
  presets: [chatPreset],
};

// Mutable so individual tests can swap in a pinned CLI preset alongside the
// chat favorite without affecting the other describe blocks.
let presetSnapshot: PresetStoreSnapshot = chatPresetSnapshot;

// Measured sidebar width. jsdom renders no `[data-slot="sidebar-gap"]`
// node, so without this mock the hook would always sit on its 256px
// fallback and the collapsed-rail alignment branch would be untestable.
let sidebarGapWidth = 256;
vi.mock("@/hooks/use-sidebar-gap-width", () => ({
  useSidebarGapWidth: () => sidebarGapWidth,
}));

vi.mock("@/hooks/use-preset-store", () => ({
  usePresetStore: () => presetSnapshot,
}));

vi.mock("@/stores/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/stores/app-store")>(),
  useActiveWorkspace: () => makeWorkspace(),
  useActiveWorkspaceId: () => state.workspaceId,
  useAppStore: vi.fn((sel: (s: unknown) => unknown) =>
    sel({
      appState: {
        active_workspace_id: state.workspaceId,
        workspaces: [
          {
            workspace_id: "ws-1",
            workspace_type: state.workspaceType,
          },
        ],
      },
    }),
  ),
}));

vi.mock("@/stores/chat-draft-store", () => {
  interface MockDraftState {
    activeDraftId: string | null;
    draftsById: Record<string, unknown>;
  }
  const snapshot = (): MockDraftState => ({
    activeDraftId: state.activeDraftId,
    draftsById: state.activeDraftId
      ? {
          [state.activeDraftId]: {
            draftId: state.activeDraftId,
            target: { kind: "project", projectPath: "/p" },
            promoting: false,
          },
        }
      : {},
  });
  return {
    useChatDraftStore: vi.fn((sel: (s: unknown) => unknown) => sel(snapshot())),
    // Mirror the real selector so TitleBarDraftSlots resolves the draft.
    selectActiveDraft: (s: MockDraftState) =>
      s.activeDraftId ? s.draftsById[s.activeDraftId] ?? null : null,
  };
});

vi.mock("@/stores/feature-flags", () => ({
  useFeatureFlags: vi.fn((sel: (s: unknown) => unknown) =>
    sel({
      enableAgentChat: state.enableAgentChat,
      enableLazyWorkspaceCreation: state.enableLazy,
    }),
  ),
}));

vi.mock("@/stores/ui-store", () => ({
  RIGHT_PANEL_EMPTY: "empty",
  useUIStore: Object.assign(
    vi.fn((sel: (s: unknown) => unknown) =>
      sel({
        rightPanelTabs: state.rightPanelTab
          ? { "ws-1": state.rightPanelTab }
          : {},
        rightPanelWidth: 320,
        rightPanelRowWidth: state.rightPanelRowWidth,
        rightPanelMaximized: state.rightPanelMaximized,
        showAutomations: state.showAutomations,
        setRightPanelTab: state.setRightPanelTab,
        collapseRightPanel: state.collapseRightPanel,
        toggleRightPanelMaximized: state.toggleMaximized,
      }),
    ),
    { getState: () => ({ setShowSettings: vi.fn() }) },
  ),
}));

vi.mock("@/stores/synced-settings-store", () => ({
  useSyncedSettingsStore: Object.assign(
    vi.fn(() => null),
    { getState: () => ({ isLoading: false, updateSetting: vi.fn() }) },
  ),
  selectDefaultEditor: () => null,
  selectShowResourceMonitor: () => true,
}));

vi.mock("@/tauri/commands", () => ({
  detectEditors: vi.fn().mockResolvedValue([]),
  openInEditor: vi.fn().mockResolvedValue(undefined),
  agentChatCreatePane: vi.fn().mockResolvedValue("pane-new"),
  applyPreset: vi.fn().mockResolvedValue(undefined),
  undockBrowserFromRightPanel: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/toast", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const twoTabs: WorkspaceSnapshot["tabs"] = [
  { tab_id: "tab-1", kind: "terminal", title: "Chat", surface_id: "surface-1", browser_id: null, icon: null },
  { tab_id: "tab-2", kind: "terminal", title: "zsh", surface_id: "surface-2", browser_id: null, icon: null },
];
let workspaceTabs: WorkspaceSnapshot["tabs"] = [];

function makeWorkspace(): WorkspaceSnapshot {
  return {
    workspace_id: "ws-1",
    title: "demo",
    workspace_type: "standard",
    cwd: "/p",
    git_branch: "main",
    git_ahead: 0,
    git_behind: 0,
    git_additions: 0,
    git_deletions: 0,
    git_changed_files: 0,
    notification_count: 0,
    latest_agent_state: null,
    worktree_path: null,
    project_root: "/p",
    pr_number: null,
    pr_state: null,
    pr_url: null,
    linked_issue: null,
    notifications_muted: false,
    tabs: workspaceTabs,
    active_tab_id: "tab-1",
    active_surface_id: "surface-1",
    surfaces: [],
  };
}

import { TooltipProvider } from "@/components/ui/tooltip";
import { agentChatCreatePane, applyPreset } from "@/tauri/commands";
import { useTitlebarPinsStore } from "@/stores/titlebar-pins-store";
import { useRemoteConnectionStore } from "@/remote/remote-connection-store";
import { TitleBar } from "./title-bar";

function renderBar() {
  return render(
    // `delayDuration={0}` short-circuits Radix's default hover delay so
    // `userEvent.hover` + `findByText` can settle within the test timeout
    // (same pattern used in preset-bar.test.tsx).
    <TooltipProvider delayDuration={0}>
      <TitleBar sidebarOpen onToggleSidebar={() => {}} />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  workspaceTabs = [];
  sidebarGapWidth = 256;
  state.enableAgentChat = false;
  state.enableLazy = false;
  state.activeDraftId = null;
  state.workspaceId = "ws-1";
  state.workspaceType = "standard";
  state.rightPanelTab = null;
  state.rightPanelRowWidth = 0;
  state.rightPanelMaximized = false;
  state.showAutomations = false;
  state.setRightPanelTab.mockClear();
  state.collapseRightPanel.mockClear();
  state.toggleMaximized.mockClear();
  presetSnapshot = chatPresetSnapshot;
  vi.mocked(agentChatCreatePane).mockClear();
  vi.mocked(applyPreset).mockClear();
  // Titlebar tile pins are opt-in and persisted (localStorage) — reset to
  // the real default (empty) before every test so tests don't leak into
  // each other or depend on ordering.
  localStorage.clear();
  useTitlebarPinsStore.setState({ pinnedIds: [] });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  useTitlebarPinsStore.setState({ pinnedIds: [] });
});

describe("TitleBar chrome gating", () => {
  it.each(["legacy", "GUI", "utility", "covered"])("keeps plugin safety actions outside hidden chrome in %s state", (kind) => {
    state.enableAgentChat = kind !== "legacy";
    state.showAutomations = kind === "utility";
    if (kind === "covered") {
      state.rightPanelTab = "files";
      state.rightPanelMaximized = true;
    }
    const off = registry.register({
      id: "demo:safety", area: TITLEBAR_ACTIONS_AREA,
      render: () => <button type="button">Stop plugin control</button>,
    });
    try {
      renderBar();
      const stop = screen.getByRole("button", { name: "Stop plugin control" });
      expect(stop.closest(".hidden")).toBeNull();
      expect(document.querySelectorAll("[data-plugin-titlebar-actions]")).toHaveLength(1);
    } finally { cleanup(); off(); }
  });

  it("renders the legacy bar (no tabs/launcher) when the Beta is OFF", () => {
    state.enableAgentChat = false;
    const { queryByTestId } = renderBar();
    expect(queryByTestId("titlebar-tabs")).toBeNull();
    expect(queryByTestId("agent-launcher")).toBeNull();
    expect(queryByTestId("window-controls")).toBeInTheDocument();
  });

  it("names the project and shows no tab strip for a workspace with one tab", () => {
    state.enableAgentChat = true;
    workspaceTabs = twoTabs.slice(0, 1);
    const { getByTestId, queryByTestId } = renderBar();
    expect(getByTestId("titlebar-heading")).toHaveTextContent("p");
    expect(queryByTestId("titlebar-tabs")).toBeNull();
    expect(getByTestId("agent-launcher")).toBeInTheDocument();
    expect(getByTestId("titlebar-run")).toHaveAttribute("data-variant", "titlebar");
  });

  it("gives each workspace its own Run button, so a run form never crosses over", () => {
    state.enableAgentChat = true;
    workspaceTabs = twoTabs.slice(0, 1);
    const { getByTestId, rerender } = renderBar();
    const first = getByTestId("titlebar-run").getAttribute("data-mount");

    state.workspaceId = "ws-2";
    rerender(
      <TooltipProvider delayDuration={0}>
        <TitleBar sidebarOpen onToggleSidebar={() => {}} />
      </TooltipProvider>,
    );
    expect(getByTestId("titlebar-run").getAttribute("data-mount")).not.toBe(first);
  });

  it("merges tabs + launcher into the bar when the Beta is ON", () => {
    state.enableAgentChat = true;
    workspaceTabs = twoTabs;
    const { getByRole, getByTestId, queryByTestId } = renderBar();
    expect(getByTestId("titlebar-heading")).toBeInTheDocument();
    expect(getByTestId("titlebar-tabs")).toBeInTheDocument();
    expect(getByTestId("agent-launcher")).toBeInTheDocument();
    // Rehomed right cluster.
    const detailsToggle = getByTestId("workspace-details-toggle");
    const resourceMonitor = getByTestId("resource-monitor");
    const panelToggle = getByRole("button", { name: "Open panel" });
    const windowControls = getByTestId("window-controls");
    expect(detailsToggle).toBeInTheDocument();
    expect(resourceMonitor).toBeInTheDocument();
    expect(panelToggle).toBeInTheDocument();
    expect(
      detailsToggle.compareDocumentPosition(panelToggle) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      panelToggle.compareDocumentPosition(windowControls) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // Pinned tiles are opt-in (see the dedicated describe blocks below) —
    // the titlebar-pins store defaults empty, so no tile renders here even
    // though the fixture's chat preset has `pinned: true` (that flag is
    // the unrelated legacy-PresetBar concept).
    expect(queryByTestId("titlebar-favorite-builtin-chat-agent")).toBeNull();
  });

  it("renders GUI chrome as frameless floating clusters instead of a full-width bar", () => {
    state.enableAgentChat = true;
    const { getByTestId } = renderBar();
    const root = getByTestId("floating-titlebar");
    const clusters = [
      getByTestId("titlebar-sidebar-cluster"),
      getByTestId("titlebar-workspace-island"),
      getByTestId("titlebar-action-island"),
    ];

    expect(root.className).toContain("absolute");
    expect(root.className).toContain("pointer-events-none");
    expect(root.className).not.toContain("border-b");
    expect(root.className).not.toContain("bg-card");
    for (const cluster of clusters) {
      expect(cluster.className).not.toContain("border");
      expect(cluster.className).not.toContain("bg-card");
      expect(cluster.className).not.toContain("shadow");
      expect(cluster.className).not.toContain("backdrop-blur");
    }
  });

  it("mirrors the left sidebar glyph for the right-panel toggle", () => {
    state.enableAgentChat = true;
    const { getByRole } = renderBar();

    const sidebarToggle = getByRole("button", { name: "Toggle sidebar" });
    const panelToggle = getByRole("button", { name: "Open panel" });
    const sidebarIcon = sidebarToggle.querySelector(
      ".lucide-panel-left",
    ) as Element;
    const panelIcon = panelToggle.querySelector(
      ".lucide-panel-right",
    ) as Element;
    expect(sidebarIcon).toBeInTheDocument();
    expect(panelIcon).toBeInTheDocument();
    expect(sidebarToggle).toHaveClass("size-7");
    expect(panelToggle).toHaveClass("size-7");
    expect(sidebarToggle).toHaveClass("text-muted-foreground");
    expect(panelToggle).toHaveClass("text-muted-foreground");
    // Mirrored means identical: the same box. Stroke weight is one
    // base-layer rule for the whole app, so neither glyph carries one.
    expect(geometryFingerprint(sidebarIcon)).toBe(
      geometryFingerprint(panelIcon),
    );
    expect(sidebarIcon).toHaveClass("size-3.5");
  });

  it("keeps the open right-panel toggle frameless", () => {
    state.enableAgentChat = true;
    state.rightPanelTab = "files";
    const { getByRole } = renderBar();
    const panelToggle = getByRole("button", { name: "Close panel" });
    expect(panelToggle).toHaveClass("text-foreground");
    expect(panelToggle).not.toHaveClass("bg-card");
  });

  it("puts the monitor, details, panel and window controls in one fixed run", () => {
    state.enableAgentChat = true;
    const { getByRole, getByTestId, queryByTestId, queryByRole } = renderBar();
    const cluster = getByTestId("titlebar-panel-cluster");
    const monitor = getByTestId("resource-monitor");
    const details = getByRole("button", { name: "Workspace details" });
    const panel = getByRole("button", { name: "Open panel" });

    // Run and the editor launcher moved into the details card.
    expect(queryByTestId("titlebar-primary-actions")).toBeNull();
    expect(queryByRole("button", { name: "Choose editor" })).toBeNull();
    // The monitor leads the fixed corner cluster rather than riding the
    // workspace band, so it keeps its place when the panel opens.
    expect(getByTestId("titlebar-action-island")).not.toContainElement(monitor);
    for (const el of [monitor, details, panel]) expect(cluster).toContainElement(el);
    expect(monitor).toHaveAttribute("data-variant", "ghost");
    expect(monitor.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(details.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // One 4px rhythm (32px glyph pitch, like the window buttons).
    expect(cluster).toHaveClass("gap-1");
  });

  it("keeps the header frameless: no plates behind the control groups", () => {
    // Transcript text dissolves before it reaches the band (see the
    // `--transcript-top-clear` mask in globals.css), so the controls never
    // need a background of their own.
    state.enableAgentChat = true;
    const { getByTestId, queryByTestId } = renderBar();

    expect(queryByTestId("titlebar-corner-plate")).toBeNull();
    for (const id of ["titlebar-workspace-island", "titlebar-action-island"]) {
      expect(getByTestId(id)).not.toHaveAttribute("data-raised");
      expect(getByTestId(id).className).not.toMatch(/titlebar-(island|plate)/);
    }
  });

  it("renders the GUI draft chrome (draft pill + draft launcher) while a lazy-creation draft is active", () => {
    // Regression coverage: the draft used to fall back to the legacy
    // h-9 bar + PresetBar rows, so pressing "+" flashed the old chrome
    // until the first prompt materialised the workspace.
    state.enableAgentChat = true;
    state.enableLazy = true;
    state.activeDraftId = "draft-1";
    const { getByTestId, queryByRole, queryByTestId } = renderBar();
    expect(getByTestId("titlebar-draft-tab")).toBeInTheDocument();
    expect(getByTestId("draft-agent-launcher")).toBeInTheDocument();
    // Workspace slots + workspace-scoped controls stay off — the
    // backend's "active workspace" is whatever was focused before the
    // draft opened, which is not what's on screen.
    expect(queryByTestId("titlebar-tabs")).toBeNull();
    expect(queryByTestId("agent-launcher")).toBeNull();
    expect(queryByTestId("workspace-details-toggle")).toBeNull();
    expect(queryByRole("button", { name: "Open panel" })).toBeNull();
    // Shared shell bits still render.
    expect(getByTestId("titlebar-sidebar-cluster")).toBeInTheDocument();
    expect(getByTestId("window-controls")).toBeInTheDocument();
  });

  it("keeps the legacy bar for a draft when the Beta flag is off", () => {
    state.enableAgentChat = false;
    state.enableLazy = true;
    state.activeDraftId = "draft-1";
    const { queryByTestId } = renderBar();
    expect(queryByTestId("titlebar-draft-tab")).toBeNull();
    expect(queryByTestId("draft-agent-launcher")).toBeNull();
  });
});

describe("TitleBar GUI chrome — floating placement", () => {
  it("starts the workspace band after the measured sidebar", () => {
    state.enableAgentChat = true;
    const { getByTestId } = renderBar();
    const band = getByTestId("titlebar-floating-band");
    // jsdom has no real `SidebarProvider` DOM to measure (no
    // `[data-slot="sidebar-gap"]` node exists in this test tree), so
    // `useSidebarGapWidth` stays on its fallback — which matches
    // `SidebarProvider`'s own default width (256px). The floating band
    // begins six pixels beyond that edge and stops one 4px rhythm gap
    // before the fixed cluster and the window controls (100, plus 2). The
    // synced-settings mock reads every setting as unset, so the monitor's
    // slot is not reserved: details + panel toggle = 28 + 4 + 28. The hidden
    // expand control must not leave an empty slot while the panel is closed.
    expect(band.style.left).toBe("262px");
    expect(band.style.right).toBe("166px");
  });

  it("moves the workspace actions left of an open right panel", () => {
    state.enableAgentChat = true;
    state.rightPanelTab = "files";
    const { getByTestId } = renderBar();
    expect(getByTestId("titlebar-floating-band").style.right).toBe("328px");
  });

  // Once the row is measured the panel draws the stored width clamped to it
  // (320px stored, 360px drawn), so the band must stop at that drawn edge.
  it("keeps the band at the drawn panel edge once the row is measured", () => {
    state.enableAgentChat = true;
    state.rightPanelTab = "files";
    state.rightPanelRowWidth = 800;
    const { getByTestId } = renderBar();
    expect(getByTestId("titlebar-floating-band").style.right).toBe("368px");
  });

  it("keeps the sidebar toggle at the corner inset beside an expanded sidebar", () => {
    state.enableAgentChat = true;
    const { getByTestId } = renderBar();
    expect(getByTestId("titlebar-sidebar-cluster").style.left).toBe("6px");
  });

  it("centres the sidebar toggle over the collapsed icon rail", () => {
    state.enableAgentChat = true;
    // `--sidebar-width-icon` = 3.25rem: the rail centres its 28px icon
    // column, so the 28px toggle sits at (52 - 28) / 2 to join that axis.
    sidebarGapWidth = 52;
    const { getByTestId } = renderBar();
    expect(getByTestId("titlebar-sidebar-cluster").style.left).toBe("12px");
  });

  it("renders the sidebar toggle as a compact frameless cluster", () => {
    state.enableAgentChat = true;
    const { getByTestId } = renderBar();
    const cluster = getByTestId("titlebar-sidebar-cluster");
    expect(cluster.className).toContain("absolute");
    expect(cluster.style.width).toBe("");
    expect(cluster.className).not.toContain("border");
    expect(cluster.className).not.toContain("bg-card");
  });

  it("spans the full width for a draft even when the backend workspace has its panel open", () => {
    // Regression: the band read `rightPanelTabs` for the backend-active
    // workspace, which during a lazy draft is whatever was focused *before*
    // the draft opened. The draft surface never renders that panel, so the
    // band stopped ~328px short of the right edge with the resource monitor
    // floating mid-air over empty space.
    state.enableAgentChat = true;
    state.enableLazy = true;
    state.activeDraftId = "draft-1";
    state.rightPanelTab = "files";
    const { getByTestId } = renderBar();
    expect(getByTestId("titlebar-floating-band").style.right).toBe("104px");
  });
});

// The complaint this cluster answers: with the panel closed the toggle sat
// at the window's top-right; opening the panel moved it hundreds of pixels
// left, to the *left edge* of a 40px empty strip above the panel's own tabs.
// Nothing about a panel control should depend on the panel's width.
describe("TitleBar GUI chrome — workspace details card", () => {
  it("hands the host the workspace column and matches the gap below the titlebar buttons", () => {
    state.enableAgentChat = true;
    state.rightPanelRowWidth = 1600;
    const { getByTestId } = renderBar();
    const host = getByTestId("workspace-details-host");
    expect(host).toHaveAttribute("data-column-width", "1600");
    expect(host).toHaveAttribute("data-right-inset", "0");
    expect(host).toHaveAttribute("data-edge-gap", "10");
  });

  it("moves the card's corner to the open panel's edge", () => {
    state.enableAgentChat = true;
    state.rightPanelTab = "files";
    state.rightPanelRowWidth = 1600;
    const { getByTestId } = renderBar();
    const host = getByTestId("workspace-details-host");
    // 320px stored, drawn at the 360px minimum.
    expect(host).toHaveAttribute("data-column-width", "1240");
    expect(host).toHaveAttribute("data-right-inset", "360");
    expect(host).toHaveAttribute("data-edge-gap", "10");
  });

  it("has no card while the panel is fully expanded", () => {
    state.enableAgentChat = true;
    state.rightPanelTab = "files";
    state.rightPanelMaximized = true;
    const { queryByTestId } = renderBar();
    expect(queryByTestId("workspace-details-host")).toBeNull();
  });
});

describe("TitleBar GUI chrome — fixed panel cluster", () => {
  it("pins the cluster to the same corner whether the panel is open or closed", () => {
    state.enableAgentChat = true;
    const closed = renderBar();
    const closedRight = closed.getByTestId("titlebar-panel-cluster").style.right;
    cleanup();

    state.rightPanelTab = "files";
    const open = renderBar();
    expect(open.getByTestId("titlebar-panel-cluster").style.right).toBe(
      closedRight,
    );
    expect(closedRight).toBe("102px");
  });

  it("offers full-expand only while the panel is on screen", () => {
    state.enableAgentChat = true;
    const closed = renderBar();
    expect(closed.queryByTestId("right-panel-maximize")).toBeNull();
    cleanup();

    state.rightPanelTab = "files";
    const open = renderBar();
    fireEvent.click(open.getByTestId("right-panel-maximize"));
    expect(state.toggleMaximized).toHaveBeenCalledWith("ws-1");
  });

  // Full-expand hands the whole content row to the panel, so workspace tabs
  // and actions would be chrome for a zero-width column drawn on top of the
  // panel's own row.
  it("hides the workspace band while the panel is fully expanded", () => {
    state.enableAgentChat = true;
    state.rightPanelTab = "files";
    state.rightPanelMaximized = true;
    state.rightPanelRowWidth = 900;
    const { getByTestId } = renderBar();
    expect(getByTestId("titlebar-floating-band")).toHaveClass("hidden");
    // Maximized, the panel starts where the sidebar ends, so the drag layer
    // covers only the sidebar gap.
    const layer = getByTestId("titlebar-drag-layer");
    expect(layer.style.width).toBe("256px");
    expect(layer.style.right).toBe("");
  });

  // Regression: the row measurement can stay 0 when the workspace first
  // mounted without a content row. The layer used to fall back to
  // `right: <stored panel width>` and cover the maximized panel's tab row,
  // `+` included.
  it("keeps the drag layer off a maximized panel before the row is measured", () => {
    state.enableAgentChat = true;
    state.rightPanelTab = "files";
    state.rightPanelMaximized = true;
    state.rightPanelRowWidth = 0;
    const { getByTestId } = renderBar();
    const layer = getByTestId("titlebar-drag-layer");
    expect(layer.style.width).toBe("256px");
    expect(layer.style.right).toBe("");
  });

  it("opens the panel to the picker rather than forcing Files open", () => {
    state.enableAgentChat = true;
    const { getByRole } = renderBar();
    fireEvent.click(getByRole("button", { name: "Open panel" }));
    expect(state.setRightPanelTab).toHaveBeenCalledWith("ws-1", "empty");
  });

  // A collapsed panel is not a surface: leaving the agent browser docked
  // would tell the backend the user can see a browser they can't. That rule
  // lives in the store's one collapse path (`ui-store.test.ts` covers the
  // undock itself) — what matters here is that the cluster routes through it
  // instead of writing `null` past it.
  it("collapses through the store's collapse path, not a raw tab write", () => {
    state.enableAgentChat = true;
    state.rightPanelTab = "files";
    const { getByRole } = renderBar();
    fireEvent.click(getByRole("button", { name: "Close panel" }));
    expect(state.collapseRightPanel).toHaveBeenCalledWith("ws-1");
    expect(state.setRightPanelTab).not.toHaveBeenCalled();
  });
});

describe("TitleBar GUI chrome — drag regions", () => {
  afterEach(() => {
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ = undefined;
  });

  it("keeps the full-width drag layer on desktop", () => {
    state.enableAgentChat = true;
    const { getByTestId } = renderBar();
    expect(getByTestId("titlebar-drag-layer")).toHaveClass("pointer-events-auto");
    expect(getByTestId("titlebar-drag-gap")).toHaveAttribute(
      "data-tauri-drag-region",
    );
  });

  // The tab island used to stop at 58% of the band, so tabs scrolled while
  // the drag gap beside them sat empty. The gap's floor is the cap now.
  it("lets the tabs fill the band down to the drag gap's floor", () => {
    state.enableAgentChat = true;
    const { getByTestId } = renderBar();
    expect(getByTestId("titlebar-workspace-island").className).not.toMatch(
      /max-w-/,
    );
    expect(getByTestId("titlebar-drag-gap")).toHaveClass("min-w-16", "flex-1");
  });

  it("drops every pointer-eating drag surface on the web client", () => {
    // Regression: `data-tauri-drag-region` does nothing in a browser, but the
    // full-width `inset-0` layer still swallowed pointer + wheel events for
    // the top 40px of everything below it — most visibly the right panel's
    // 45px tab row, whose triggers became effectively unclickable.
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ = true;
    state.enableAgentChat = true;
    const { getByTestId, queryByTestId } = renderBar();
    expect(queryByTestId("titlebar-drag-layer")).toBeNull();
    const gap = getByTestId("titlebar-drag-gap");
    expect(gap).toHaveClass("pointer-events-none");
    expect(gap).not.toHaveAttribute("data-tauri-drag-region");
  });
});

describe("TitleBar GUI chrome — pinned preset tiles default to none", () => {
  it("renders no tiles when the titlebar-pins store is empty, even though every preset has preset.pinned=true", () => {
    // Regression coverage: `preset.pinned` means "show in the legacy
    // PresetBar" (src-tauri/src/presets.rs ships that true on nearly
    // every built-in). Tiles here must be gated on the separate,
    // user-controlled `useTitlebarPinsStore`, which defaults to empty.
    state.enableAgentChat = true;
    presetSnapshot = {
      ...chatPresetSnapshot,
      presets: [chatPreset, pinnedCliPreset],
    };
    const { queryByTestId } = renderBar();
    expect(queryByTestId("titlebar-favorite-builtin-chat-agent")).toBeNull();
    expect(queryByTestId("titlebar-pin-cli-claude")).toBeNull();
  });
});

describe("TitleBar GUI chrome — pinned preset tiles", () => {
  beforeEach(() => {
    state.enableAgentChat = true;
    presetSnapshot = {
      ...chatPresetSnapshot,
      presets: [chatPreset, pinnedCliPreset],
    };
    // Opt both builtins into the titlebar-pin store so this describe block
    // still exercises tile rendering/launch behavior end to end.
    useTitlebarPinsStore.setState({
      pinnedIds: ["builtin-chat-agent", "cli-claude"],
    });
  });

  it("renders the chat favorite tile and launches a new chat tab on click", async () => {
    const { getByTestId } = renderBar();
    await userEvent.click(getByTestId("titlebar-favorite-builtin-chat-agent"));
    expect(vi.mocked(agentChatCreatePane)).toHaveBeenCalledWith(
      "ws-1",
      "claude",
      null,
      "new_tab",
    );
  });

  it("renders a tile for a pinned CLI preset", () => {
    const { getByTestId } = renderBar();
    expect(getByTestId("titlebar-pin-cli-claude")).toBeInTheDocument();
  });

  it("still renders the tile for a CLI preset with preset.pinned=false, as long as its id is in the titlebar-pins store", () => {
    // `preset.pinned` is the unrelated legacy-PresetBar flag — the tile
    // here is gated purely on titlebar-pin store membership.
    presetSnapshot = {
      ...chatPresetSnapshot,
      presets: [chatPreset, { ...pinnedCliPreset, pinned: false }],
    };
    const { getByTestId } = renderBar();
    expect(getByTestId("titlebar-pin-cli-claude")).toBeInTheDocument();
  });

  it("does not render a tile for a preset.pinned=true CLI preset whose id isn't in the titlebar-pins store", () => {
    useTitlebarPinsStore.setState({ pinnedIds: ["builtin-chat-agent"] });
    const { queryByTestId } = renderBar();
    expect(queryByTestId("titlebar-pin-cli-claude")).toBeNull();
  });

  it("launches a pinned CLI preset in a new tab on plain click", async () => {
    const { getByTestId } = renderBar();
    await userEvent.click(getByTestId("titlebar-pin-cli-claude"));
    expect(vi.mocked(applyPreset)).toHaveBeenCalledWith(
      "ws-1",
      "cli-claude",
      "new_tab",
      null,
      null,
    );
  });

  it("splits a pinned CLI preset on Shift-click", () => {
    const { getByTestId } = renderBar();
    // userEvent v14's shift-modifier syntax doesn't reliably set
    // `MouseEvent.shiftKey` on the synthetic click; use `fireEvent.click`
    // with an explicit init, matching the pattern in preset-bar.test.tsx.
    fireEvent.click(getByTestId("titlebar-pin-cli-claude"), { shiftKey: true });
    expect(vi.mocked(applyPreset)).toHaveBeenCalledWith(
      "ws-1",
      "cli-claude",
      "split_pane",
      null,
      null,
    );
  });

  it("shows the preset name in a hover tooltip for a pinned tile", async () => {
    renderBar();
    await userEvent.hover(screen.getByTestId("titlebar-pin-cli-claude"));
    await waitFor(() =>
      expect(screen.getAllByText("Claude Code").length).toBeGreaterThan(0),
    );
  });
});

describe("TitleBar — web-remote connection chip placement", () => {
  afterEach(() => {
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ = undefined;
    useRemoteConnectionStore.setState({
      status: null,
      host: "",
      offlineMessage: null,
    });
  });

  it("renders the connection chip in the right cluster on the web client when connected (legacy bar)", () => {
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ = true;
    useRemoteConnectionStore.getState().setConnected("127.0.0.1:4379");
    state.enableAgentChat = false;
    const { getByTestId } = renderBar();
    expect(getByTestId("remote-connection-chip")).toBeInTheDocument();
  });

  it("renders the connection chip in the right cluster on the web client when connected (GUI chrome bar)", () => {
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ = true;
    useRemoteConnectionStore.getState().setConnected("127.0.0.1:4379");
    state.enableAgentChat = true;
    const { getByTestId } = renderBar();
    expect(getByTestId("remote-connection-chip")).toBeInTheDocument();
  });

  it("renders no chip on desktop (non-remote), byte-identical to before", () => {
    useRemoteConnectionStore.getState().setConnected("127.0.0.1:4379");
    const { queryByTestId } = renderBar();
    expect(queryByTestId("remote-connection-chip")).toBeNull();
  });

  it("renders no chip on the web client while reconnecting (that is the banner's job)", () => {
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ = true;
    useRemoteConnectionStore.getState().setReconnecting("127.0.0.1:4379");
    const { queryByTestId } = renderBar();
    expect(queryByTestId("remote-connection-chip")).toBeNull();
  });
});
