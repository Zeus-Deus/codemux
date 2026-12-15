import { describe, it, expect, beforeEach, vi } from "vitest";
import { RIGHT_PANEL_MIN_WIDTH } from "@/lib/right-panel-width";
import type { AgentBrowserSession, AppStateSnapshot } from "@/tauri/types";
import { useAppStore } from "@/stores/app-store";

const mocks = vi.hoisted(() => ({
  undock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/tauri/commands", () => ({
  undockBrowserFromRightPanel: (...args: unknown[]) => mocks.undock(...args),
}));

import { setRemoteViewHost } from "@/remote/client-view";
import { RIGHT_PANEL_EMPTY, selectProjectsLocation, useUIStore } from "./ui-store";

const STORAGE_KEY = "codemux-ui";

beforeEach(() => {
  useUIStore.setState({
    rightPanelTabs: {},
    rightPanelLastTabs: {},
    sidebarWidth: 288,
    sidebarOpen: true,
    rightPanelWidth: 320,
    rightPanelMaximized: false,
    showNewWorkspaceDialog: false,
    newWorkspaceProjectDir: null,
    showSettings: false,
    settingsSection: null,
    settingsNavigationVersion: 0,
    showFileSearch: false,
    showContentSearch: false,
    pendingWorkspaces: [],
    lastSelectedAgentId: null,
    showCommandPalette: false,
    addProjectSheet: null,
    projectsLocation: null,
    remoteProjectsLocations: {},
    onboardingProjectDir: null,
    hasSeenOnboarding: false,
    sidebarToggleFn: null,
    expandProjectRequest: null,
  });
  useAppStore.setState({ appState: null });
  mocks.undock.mockClear();
  window.localStorage.clear();
});

function seedBrowserSession(overrides: Partial<AgentBrowserSession> = {}) {
  useAppStore.setState({
    appState: {
      agent_browser_sessions: [
        {
          session_id: "agent-browser-1",
          workspace_id: "ws-1",
          cli_session_name: "ws-demo-abc123",
          stream_url: "ws://localhost:9223",
          current_url: "https://example.com",
          is_active: true,
          pane_id: null,
          browser_id: null,
          user_dismissed: false,
          right_panel_docked: true,
          ...overrides,
        },
      ],
    } as unknown as AppStateSnapshot,
  });
}

describe("ui-store — onboarding state", () => {
  describe("setOnboardingProjectDir", () => {
    it("with null flips the flag even when dir was already null", () => {
      expect(useUIStore.getState().onboardingProjectDir).toBeNull();

      useUIStore.getState().setOnboardingProjectDir(null);

      expect(useUIStore.getState().hasSeenOnboarding).toBe(true);
    });

    it("full lifecycle: enter → exit flips hasSeenOnboarding exactly once", () => {
      useUIStore.getState().setOnboardingProjectDir("/p1");
      expect(useUIStore.getState().onboardingProjectDir).toBe("/p1");
      expect(useUIStore.getState().hasSeenOnboarding).toBe(false);

      useUIStore.getState().setOnboardingProjectDir(null);
      expect(useUIStore.getState().hasSeenOnboarding).toBe(true);

      useUIStore.getState().setOnboardingProjectDir("/p2");
      expect(useUIStore.getState().hasSeenOnboarding).toBe(true);

      useUIStore.getState().setOnboardingProjectDir(null);
      expect(useUIStore.getState().onboardingProjectDir).toBeNull();
      expect(useUIStore.getState().hasSeenOnboarding).toBe(true);
    });
  });

  describe("persistence", () => {
    it("persists the allowlisted preferences", () => {
      useUIStore.setState({
        rightPanelWidth: 400,
        lastSelectedAgentId: "builtin-claude",
      });
      useUIStore.getState().setProjectsLocation("/home/user/Code");
      useUIStore.getState().setSidebarWidth(340);
      useUIStore.getState().setOnboardingProjectDir(null);

      const persisted = JSON.parse(window.localStorage.getItem(STORAGE_KEY)!);
      expect(persisted.state).toMatchObject({
        hasSeenOnboarding: true,
        projectsLocation: "/home/user/Code",
        sidebarWidth: 340,
        rightPanelWidth: 400,
        lastSelectedAgentId: "builtin-claude",
      });
    });

    it("remembers the projects location per remote host, apart from the desktop's", () => {
      const location = () => selectProjectsLocation(useUIStore.getState());
      useUIStore.getState().setProjectsLocation("/home/me/Code");
      const remote = window as { __CODEMUX_REMOTE__?: boolean };
      remote.__CODEMUX_REMOTE__ = true;
      try {
        setRemoteViewHost("https://host-a.example");
        expect(location()).toBeNull();
        useUIStore.getState().setProjectsLocation("/srv/a/projects");
        expect(location()).toBe("/srv/a/projects");

        setRemoteViewHost("https://host-b.example");
        expect(location()).toBeNull();
        useUIStore.getState().setProjectsLocation("/srv/b/projects");

        setRemoteViewHost("https://host-a.example");
        expect(location()).toBe("/srv/a/projects");
        const persisted = JSON.parse(window.localStorage.getItem(STORAGE_KEY)!);
        expect(persisted.state.remoteProjectsLocations).toEqual({
          "https://host-a.example": "/srv/a/projects",
          "https://host-b.example": "/srv/b/projects",
        });
      } finally {
        delete remote.__CODEMUX_REMOTE__;
        setRemoteViewHost("local");
      }
      expect(location()).toBe("/home/me/Code");
    });

    it("persists the sidebar's collapsed state alongside its width", () => {
      useUIStore.getState().setSidebarOpen(false);

      const persisted = JSON.parse(window.localStorage.getItem(STORAGE_KEY)!);
      expect(persisted.state.sidebarOpen).toBe(false);
      expect(persisted.state.sidebarWidth).toBe(288);
    });

    it("does NOT persist session-only state", () => {
      useUIStore.setState({
        showSettings: true,
        showFileSearch: true,
        showContentSearch: true,
        showCommandPalette: true,
        addProjectSheet: "clone",
        showNewWorkspaceDialog: true,
        showPullRequests: true,
      });
      useUIStore.getState().requestExpandProject("/home/user/proj");
      useUIStore.getState().setRightPanelRowWidth(1720);
      useUIStore.getState().setRightPanelTab("ws-1", "files");
      useUIStore.getState().toggleRightPanelMaximized("ws-1");
      useUIStore.getState().setOnboardingProjectDir("/home/user/myproj");

      const persisted = JSON.parse(window.localStorage.getItem(STORAGE_KEY)!);
      for (const key of [
        "onboardingProjectDir",
        "showSettings",
        "showFileSearch",
        "showContentSearch",
        "showCommandPalette",
        "addProjectSheet",
        "showNewWorkspaceDialog",
        "showPullRequests",
        "prBadgeSeen",
        "expandProjectRequest",
        "rightPanelRowWidth",
        "rightPanelMaximized",
      ]) {
        expect(persisted.state).not.toHaveProperty(key);
      }
    });

    it("opens the Pull Requests page, optionally on one pull request", () => {
      useUIStore.getState().setShowPullRequests(true, {
        projectRoot: "/repo",
        number: 285,
      });
      expect(useUIStore.getState().showPullRequests).toBe(true);
      expect(useUIStore.getState().pendingPrSelection).toEqual({
        projectRoot: "/repo",
        number: 285,
      });

      useUIStore.getState().clearPendingPrSelection();
      expect(useUIStore.getState().pendingPrSelection).toBeNull();

      useUIStore.getState().setShowPullRequests(false);
      expect(useUIStore.getState().showPullRequests).toBe(false);
      expect(useUIStore.getState().pendingPrSelection).toBeNull();
    });

    it("keeps at most one utility page open, and Back closes it", () => {
      useUIStore.getState().setShowPullRequests(true, { projectRoot: "/repo", number: 1 });
      useUIStore.getState().setShowDevices(true);
      expect(useUIStore.getState().showPullRequests).toBe(false);
      expect(useUIStore.getState().pendingPrSelection).toBeNull();
      expect(useUIStore.getState().showDevices).toBe(true);

      useUIStore.getState().setShowAutomations(true);
      expect(useUIStore.getState().showDevices).toBe(false);
      expect(useUIStore.getState().showAutomations).toBe(true);

      useUIStore.getState().setShowUsage(true);
      expect(useUIStore.getState().showAutomations).toBe(false);
      expect(useUIStore.getState().showUsage).toBe(true);

      useUIStore.getState().closeUtilityPages();
      expect(useUIStore.getState().showAutomations).toBe(false);
      expect(useUIStore.getState().showDevices).toBe(false);
      expect(useUIStore.getState().showPullRequests).toBe(false);
      expect(useUIStore.getState().showUsage).toBe(false);
    });

    it("accumulates the badge keys the page has shown", () => {
      useUIStore.setState({ prBadgeSeen: [] });
      useUIStore.getState().markPrBadgeSeen(["/repo 1", "/repo 2"]);
      useUIStore.getState().markPrBadgeSeen(["/repo 2", "/repo 3"]);
      expect(useUIStore.getState().prBadgeSeen).toEqual([
        "/repo 1",
        "/repo 2",
        "/repo 3",
      ]);
    });

    it("keeps the width the user asked for, not the width that fits today", () => {
      useUIStore.getState().setRightPanelWidth(1400);
      expect(useUIStore.getState().rightPanelWidth).toBe(1400);
    });

    it("still refuses a width below the panel minimum", () => {
      useUIStore.getState().setRightPanelWidth(10);
      expect(useUIStore.getState().rightPanelWidth).toBe(RIGHT_PANEL_MIN_WIDTH);
    });

    it("resets to the window-relative default, as if never dragged", () => {
      useUIStore.getState().setRightPanelWidth(900);
      useUIStore.getState().resetRightPanelWidth();
      expect(useUIStore.getState().rightPanelWidth).toBeNull();
    });

  });
});

describe("ui-store — expand-project request (Needs-you jump)", () => {
  it("requestExpandProject records the target and clearExpandProjectRequest clears a match", () => {
    useUIStore.getState().requestExpandProject("/home/user/alpha");
    expect(useUIStore.getState().expandProjectRequest).toBe("/home/user/alpha");
    useUIStore.getState().clearExpandProjectRequest("/home/user/alpha");
    expect(useUIStore.getState().expandProjectRequest).toBeNull();
  });

  it("clearExpandProjectRequest is a no-op for a non-matching path (newer request wins)", () => {
    useUIStore.getState().requestExpandProject("/home/user/beta");
    useUIStore.getState().clearExpandProjectRequest("/home/user/alpha");
    expect(useUIStore.getState().expandProjectRequest).toBe("/home/user/beta");
  });
});

describe("ui-store — right-panel full expand", () => {
  it("is off by default and only toggles while the panel is open", () => {
    expect(useUIStore.getState().rightPanelMaximized).toBe(false);

    useUIStore.getState().toggleRightPanelMaximized("ws-1");
    expect(useUIStore.getState().rightPanelMaximized).toBe(false);

    useUIStore.getState().setRightPanelTab("ws-1", "files");
    useUIStore.getState().toggleRightPanelMaximized("ws-1");
    expect(useUIStore.getState().rightPanelMaximized).toBe(true);
  });

  it("leaves the stored width untouched, so restoring is exact", () => {
    useUIStore.getState().setRightPanelWidth(612);
    useUIStore.getState().setRightPanelTab("ws-1", "files");

    useUIStore.getState().toggleRightPanelMaximized("ws-1");
    expect(useUIStore.getState().rightPanelWidth).toBe(612);

    useUIStore.getState().toggleRightPanelMaximized("ws-1");
    expect(useUIStore.getState().rightPanelMaximized).toBe(false);
    expect(useUIStore.getState().rightPanelWidth).toBe(612);
  });

  it("clears on collapse, so the app can't come back to a hidden workspace", () => {
    useUIStore.getState().setRightPanelTab("ws-1", "files");
    useUIStore.getState().toggleRightPanelMaximized("ws-1");
    useUIStore.getState().setRightPanelTab("ws-1", null);
    expect(useUIStore.getState().rightPanelMaximized).toBe(false);
  });

});

describe("ui-store — the empty-panel sentinel", () => {
  it("opens the panel without joining the deck", () => {
    useUIStore.setState({ rightPanelPanes: { "ws-1": ["files"] } });
    useUIStore.getState().setRightPanelTab("ws-1", RIGHT_PANEL_EMPTY);

    expect(useUIStore.getState().getRightPanelTab("ws-1")).toBe(
      RIGHT_PANEL_EMPTY,
    );
    expect(useUIStore.getState().getRightPanelPanes("ws-1")).toEqual(["files"]);
  });

  it("reopens on the pane the panel was collapsed from", () => {
    useUIStore.setState({
      rightPanelPanes: { "ws-1": ["files", "diff", "review"] },
    });
    useUIStore.getState().setRightPanelTab("ws-1", "review");
    useUIStore.getState().collapseRightPanel("ws-1");

    useUIStore.getState().setRightPanelTab("ws-1", RIGHT_PANEL_EMPTY);

    expect(useUIStore.getState().getRightPanelTab("ws-1")).toBe("review");
  });

  it("falls back to the picker when the remembered pane left the deck", () => {
    useUIStore.setState({ rightPanelPanes: { "ws-1": ["files", "review"] } });
    useUIStore.getState().setRightPanelTab("ws-1", "review");
    useUIStore.getState().collapseRightPanel("ws-1");
    useUIStore.getState().closeRightPanelPane("ws-1", "review");

    useUIStore.getState().setRightPanelTab("ws-1", RIGHT_PANEL_EMPTY);

    expect(useUIStore.getState().getRightPanelTab("ws-1")).toBe(
      RIGHT_PANEL_EMPTY,
    );
  });

  it("catches the last closed pane instead of collapsing the panel", () => {
    useUIStore.setState({
      rightPanelPanes: { "ws-1": ["files"] },
      rightPanelTabs: { "ws-1": "files" },
    });
    useUIStore.getState().closeRightPanelPane("ws-1", "files");

    expect(useUIStore.getState().getRightPanelPanes("ws-1")).toEqual([]);
    expect(useUIStore.getState().getRightPanelTab("ws-1")).toBe(
      RIGHT_PANEL_EMPTY,
    );
  });
});

describe("ui-store — reorderRightPanelPanes", () => {
  it("applies the strip's new order", () => {
    useUIStore.setState({
      rightPanelPanes: { "ws-1": ["files", "changes", "review"] },
    });
    useUIStore
      .getState()
      .reorderRightPanelPanes("ws-1", ["review", "files", "changes"]);
    expect(useUIStore.getState().getRightPanelPanes("ws-1")).toEqual([
      "review",
      "files",
      "changes",
    ]);
  });

  it("keeps panes the strip is not showing in their slots", () => {
    useUIStore.setState({
      rightPanelPanes: { "ws-1": ["files", "tasks", "changes", "review"] },
    });
    useUIStore
      .getState()
      .reorderRightPanelPanes("ws-1", ["review", "changes", "files"]);
    expect(useUIStore.getState().getRightPanelPanes("ws-1")).toEqual([
      "review",
      "tasks",
      "changes",
      "files",
    ]);
  });

  it("is a no-op for an unchanged order", () => {
    useUIStore.setState({ rightPanelPanes: { "ws-1": ["files", "changes"] } });
    const before = useUIStore.getState().rightPanelPanes;
    useUIStore.getState().reorderRightPanelPanes("ws-1", ["files", "changes"]);
    expect(useUIStore.getState().rightPanelPanes).toBe(before);
  });
});

describe("ui-store — collapsing the right panel releases the agent browser", () => {
  it("undocks a docked session, without marking it dismissed", () => {
    seedBrowserSession();
    useUIStore.getState().setRightPanelTab("ws-1", "browser");

    useUIStore.getState().collapseRightPanel("ws-1");

    expect(mocks.undock).toHaveBeenCalledWith("ws-1", false);
    expect(useUIStore.getState().getRightPanelTab("ws-1")).toBeNull();
    expect(useUIStore.getState().getRightPanelPanes("ws-1")).toContain(
      "browser",
    );
  });

  it("does not undock when the session lives in a main-area pane instead", () => {
    seedBrowserSession({ right_panel_docked: false, pane_id: "pane-9" });
    useUIStore.getState().setRightPanelTab("ws-1", "files");

    useUIStore.getState().collapseRightPanel("ws-1");

    expect(mocks.undock).not.toHaveBeenCalled();
  });

  it("leaves another workspace's docked session alone", () => {
    seedBrowserSession();

    useUIStore.getState().collapseRightPanel("ws-2");

    expect(mocks.undock).not.toHaveBeenCalled();
  });

  // The backstop: a caller that still writes `null` the old way gets the
  // undock too, so the invariant cannot be bypassed by a new call site.
  it("routes setRightPanelTab(ws, null) through the same path", () => {
    seedBrowserSession();
    useUIStore.getState().setRightPanelTab("ws-1", "browser");

    useUIStore.getState().setRightPanelTab("ws-1", null);

    expect(mocks.undock).toHaveBeenCalledTimes(1);
    expect(mocks.undock).toHaveBeenCalledWith("ws-1", false);
    expect(useUIStore.getState().getRightPanelTab("ws-1")).toBeNull();
  });

  it("covers the by-identity toggle collapsing onto itself", () => {
    seedBrowserSession();
    useUIStore.getState().setRightPanelTab("ws-1", "tasks");

    useUIStore.getState().toggleRightPanel("ws-1", "tasks");

    expect(mocks.undock).toHaveBeenCalledWith("ws-1", false);
    expect(useUIStore.getState().getRightPanelTab("ws-1")).toBeNull();
  });

});


it("distinguishes repeated requests for the same mounted Settings page", () => {
  const open = useUIStore.getState().setShowSettings;
  open(true, "appearance");
  const first = useUIStore.getState().settingsNavigationVersion;
  open(true, "appearance");
  expect(useUIStore.getState().settingsNavigationVersion).toBe(first + 1);
  expect(useUIStore.getState().settingsSection).toBe("appearance");
  const persisted = JSON.parse(localStorage.getItem(STORAGE_KEY)!);
  expect(persisted.state).not.toHaveProperty("settingsNavigationVersion");
});

it("opens a plugin's settings without persisting its one-shot selection", () => {
  useUIStore.getState().openPluginSettings("installation-one");
  expect(useUIStore.getState().showSettings).toBe(true);
  expect(useUIStore.getState().settingsSection).toBe("plugins");
  expect(useUIStore.getState().pendingPluginSettingsSelection).toBe("installation-one");
  const persisted = JSON.parse(localStorage.getItem(STORAGE_KEY)!);
  expect(persisted.state).not.toHaveProperty("pendingPluginSettingsSelection");
  useUIStore.getState().setShowSettings(false);
  expect(useUIStore.getState().pendingPluginSettingsSelection).toBeNull();
});

describe("ui-store — forgetting plugin panes", () => {
  const brief = "plugin:test-plugin:brief" as const;
  const other = "plugin:other-plugin:view" as const;
  const isBrief = (pane: string) => pane === brief;

  it("drops the pane everywhere without recording a dismissal", () => {
    useUIStore.setState({
      rightPanelPanes: {
        "ws-1": ["files", brief, "changes"],
        "ws-2": [brief, other],
      },
      rightPanelDismissedPanes: { "ws-1": ["tasks", brief] },
      rightPanelTabs: { "ws-1": brief, "ws-2": other },
      rightPanelLastTabs: { "ws-3": brief },
    });

    useUIStore.getState().forgetRightPanelPanes(isBrief);

    const s = useUIStore.getState();
    expect(s.rightPanelPanes).toEqual({
      "ws-1": ["files", "changes"],
      "ws-2": [other],
    });
    expect(s.rightPanelDismissedPanes).toEqual({ "ws-1": ["tasks"] });
    expect(s.rightPanelTabs).toEqual({ "ws-1": "changes", "ws-2": other });
    expect(s.rightPanelLastTabs).toEqual({});
  });

  it("lands on the picker when the forgotten pane was the only one", () => {
    useUIStore.setState({
      rightPanelPanes: { "ws-1": [brief] },
      rightPanelDismissedPanes: {},
      rightPanelTabs: { "ws-1": brief },
    });

    useUIStore.getState().forgetRightPanelPanes(isBrief);

    expect(useUIStore.getState().rightPanelPanes["ws-1"]).toEqual([]);
    expect(useUIStore.getState().rightPanelTabs["ws-1"]).toBe(
      RIGHT_PANEL_EMPTY,
    );
  });

  it("keeps a collapsed panel collapsed and changes nothing when no pane matches", () => {
    useUIStore.setState({
      rightPanelPanes: { "ws-1": ["files", brief] },
      rightPanelDismissedPanes: {},
      rightPanelTabs: { "ws-1": null },
    });
    const before = useUIStore.getState();

    useUIStore.getState().forgetRightPanelPanes((pane) => pane === other);
    expect(useUIStore.getState()).toBe(before);

    useUIStore.getState().forgetRightPanelPanes(isBrief);
    expect(useUIStore.getState().rightPanelTabs["ws-1"]).toBeNull();
    expect(useUIStore.getState().rightPanelPanes["ws-1"]).toEqual(["files"]);
  });
});

describe("ui-store — subagent attention dismissals", () => {
  beforeEach(() => {
    useUIStore.setState({ dismissedSubagentAttention: [] });
    window.localStorage.clear();
  });

  it("persists dismissals so failure cards stay dismissed after a restart", () => {
    useUIStore.getState().dismissSubagentAttention("sub-1");

    const persisted = JSON.parse(window.localStorage.getItem(STORAGE_KEY)!);
    expect(persisted.state.dismissedSubagentAttention).toEqual(["sub-1"]);
  });

  it("keeps only the newest dismissals", () => {
    for (let i = 0; i < 205; i++) {
      useUIStore.getState().dismissSubagentAttention(`sub-${i}`);
    }
    const dismissed = useUIStore.getState().dismissedSubagentAttention;
    expect(dismissed).toHaveLength(200);
    expect(dismissed[0]).toBe("sub-5");
    expect(dismissed[dismissed.length - 1]).toBe("sub-204");
  });
});
