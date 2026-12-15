import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  applyDeltaToSnapshot,
  buildSessionWorkspaceIndex,
  confirmsPending,
  DELTA_BUFFER_LIMIT,
  findWorkspaceIdForPane,
  getSessionWorkspaceId,
  groupWorkspacesByProject,
  resolveProjectRoot,
  selectActiveWorkspaceId,
  useAppStore,
} from "./app-store";
import type {
  ActiveWorkspaceDelta,
  AppStateDelta,
  AppStateSnapshot,
  PaneNodeSnapshot,
  SurfaceSnapshot,
  WorkspaceSnapshot,
} from "@/tauri/types";

function makeWs(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  return {
    workspace_id: "ws-1",
    title: "Test",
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

describe("resolveProjectRoot", () => {
  it("prefers project_root so worktrees group with their main repo", () => {
    const ws = makeWs({
      cwd: "/home/user/.codemux/worktrees/myapp/feature-branch",
      worktree_path: "/home/user/.codemux/worktrees/myapp/feature-branch",
      project_root: "/home/user/projects/myapp",
    });
    expect(resolveProjectRoot(ws)).toBe("/home/user/projects/myapp");
  });

  it("falls back to cwd for old workspaces without project_root", () => {
    const ws = makeWs({ cwd: "/home/user/projects/legacy-app", project_root: null });
    expect(resolveProjectRoot(ws)).toBe("/home/user/projects/legacy-app");
  });
});

describe("groupWorkspacesByProject", () => {
  it("extracts the basename from Windows backslash paths", () => {
    const workspaces = [
      makeWs({ workspace_id: "ws-1", project_root: "C:\\Users\\muso4\\projects\\codemux" }),
      makeWs({ workspace_id: "ws-2", project_root: "C:\\Users\\muso4\\projects\\codemux" }),
    ];

    const groups = groupWorkspacesByProject(workspaces, null);

    expect(groups).toHaveLength(1);
    expect(groups[0].projectName).toBe("codemux");
    expect(groups[0].projectPath).toBe("C:\\Users\\muso4\\projects\\codemux");
  });

  it("disambiguates duplicate Windows project basenames", () => {
    const workspaces = [
      makeWs({ workspace_id: "ws-1", project_root: "C:\\Users\\muso4\\work\\app" }),
      makeWs({ workspace_id: "ws-2", project_root: "C:\\Users\\muso4\\personal\\app" }),
    ];

    const groups = groupWorkspacesByProject(workspaces, null);

    const names = groups.map((g) => g.projectName).sort();
    expect(names).toEqual(["personal/app", "work/app"]);
  });

  it("grows the path tail until duplicate labels are actually unique", () => {
    const workspaces = [
      makeWs({ workspace_id: "ws-1", project_root: "/home/alice/projects/app" }),
      makeWs({ workspace_id: "ws-2", project_root: "/home/bob/projects/app" }),
    ];

    const groups = groupWorkspacesByProject(workspaces, null);

    const names = groups.map((g) => g.projectName).sort();
    expect(names).toEqual(["alice/projects/app", "bob/projects/app"]);
    expect(names).not.toContain("projects/app");
  });

  it("tags the remote copy with its host and keeps the local copy clean", () => {
    const workspaces = [
      makeWs({
        workspace_id: "ws-local",
        project_root: "/home/zeus/projects/partpilot",
        host_id: null,
      }),
      makeWs({
        workspace_id: "ws-remote",
        project_root: "/home/deus/projects/partpilot",
        host_id: 7,
      }),
    ];

    const groups = groupWorkspacesByProject(
      workspaces,
      null,
      new Map([[7, "pandora"]]),
    );

    const byName = new Map(groups.map((g) => [g.projectName, g]));
    expect(byName.has("partpilot")).toBe(true);
    expect(byName.get("partpilot")!.projectPath).toBe(
      "/home/zeus/projects/partpilot",
    );
    expect(byName.has("partpilot · pandora")).toBe(true);
    expect(byName.get("partpilot · pandora")!.projectPath).toBe(
      "/home/deus/projects/partpilot",
    );
    expect(groups.map((g) => g.projectName)).not.toContain(
      "projects/partpilot",
    );
  });

  it("falls back to path tails when host names are unavailable", () => {
    const workspaces = [
      makeWs({
        workspace_id: "ws-local",
        project_root: "/home/zeus/projects/partpilot",
        host_id: null,
      }),
      makeWs({
        workspace_id: "ws-remote",
        project_root: "/home/deus/projects/partpilot",
        host_id: 7,
      }),
    ];

    const groups = groupWorkspacesByProject(workspaces, null);

    const names = groups.map((g) => g.projectName).sort();
    expect(names).toEqual(["deus/projects/partpilot", "zeus/projects/partpilot"]);
  });

  it("disambiguates two same-named projects on the same remote host by path", () => {
    const workspaces = [
      makeWs({
        workspace_id: "ws-1",
        project_root: "/home/deus/work/app",
        host_id: 7,
      }),
      makeWs({
        workspace_id: "ws-2",
        project_root: "/home/deus/personal/app",
        host_id: 7,
      }),
    ];

    const groups = groupWorkspacesByProject(
      workspaces,
      null,
      new Map([[7, "pandora"]]),
    );

    const names = groups.map((g) => g.projectName).sort();
    expect(names).toEqual(["personal/app", "work/app"]);
  });
});


describe("groupWorkspacesByProject — Home labelling (Stage A)", () => {
  it("falls back to path-basename grouping when homeDir is null", () => {
    const workspaces = [
      makeWs({ workspace_id: "ws-home", project_root: "/home/user" }),
      makeWs({ workspace_id: "ws-proj", project_root: "/home/user/projects/myapp" }),
    ];

    const names = groupWorkspacesByProject(workspaces, null).map((g) => g.projectName).sort();
    expect(names).toEqual(["myapp", "user"]);
    expect(groupWorkspacesByProject([], null)).toEqual([]);
  });

  it("collects $HOME-rooted workspaces into a single 'Home' group", () => {
    const workspaces = [
      makeWs({ workspace_id: "ws-home-1", project_root: "/home/user" }),
      makeWs({ workspace_id: "ws-proj", project_root: "/home/user/projects/myapp" }),
      makeWs({ workspace_id: "ws-home-2", project_root: "/home/user" }),
    ];

    const groups = groupWorkspacesByProject(workspaces, "/home/user");
    const byName = new Map(groups.map((g) => [g.projectName, g]));
    expect(byName.get("Home")!.projectPath).toBe("/home/user");
    expect(byName.get("Home")!.workspaces.map((w) => w.workspace_id)).toEqual([
      "ws-home-1",
      "ws-home-2",
    ]);
    expect(byName.get("myapp")!.workspaces.map((w) => w.workspace_id)).toEqual([
      "ws-proj",
    ]);
  });

  it("groups a legacy WorkspaceType::Home workspace under 'Home' by path, ignoring the variant tag", () => {
    const legacyHome = makeWs({
      workspace_id: "ws-legacy-home",
      workspace_type: "home",
      cwd: "/home/user",
      project_root: "/home/user",
    });

    const groups = groupWorkspacesByProject([legacyHome], "/home/user");
    expect(groups).toHaveLength(1);
    expect(groups[0].projectName).toBe("Home");
    expect(groups[0].projectPath).toBe("/home/user");
  });
});

function termPane(paneId: string, sessionId: string): PaneNodeSnapshot {
  return { kind: "terminal", pane_id: paneId, session_id: sessionId, title: "" };
}

function browserPane(paneId: string): PaneNodeSnapshot {
  return { kind: "browser", pane_id: paneId, browser_id: "br", title: "" };
}

function chatPane(paneId: string): PaneNodeSnapshot {
  return {
    kind: "agent_chat",
    pane_id: paneId,
    title: "",
    thread_id: null,
    provider: null,
    cwd: null,
  };
}

function split(...children: PaneNodeSnapshot[]): PaneNodeSnapshot {
  return {
    kind: "split",
    pane_id: "split-" + children.map((c) => c.pane_id).join("-"),
    direction: "horizontal",
    child_sizes: children.map(() => 1 / children.length),
    children,
  };
}

function makeSurface(root: PaneNodeSnapshot, surfaceId = "sf-1"): SurfaceSnapshot {
  return { surface_id: surfaceId, title: "", root, active_pane_id: root.pane_id };
}

function makeAppState(workspaces: WorkspaceSnapshot[]): AppStateSnapshot {
  return {
    schema_version: 1,
    active_workspace_id: workspaces[0]?.workspace_id ?? "",
    workspaces,
    terminal_sessions: [],
    browser_sessions: [],
    agent_browser_sessions: [],
    notifications: [],
    detected_ports: [],
    pane_statuses: {},
    persistence: {
      schema_version: 1,
      stores_layout_metadata: true,
      stores_terminal_metadata: true,
      stores_live_process_state: true,
    },
    config: {
      config_version: 1,
      default_shell: null,
      theme_source: "default",
      linux_first: false,
      notification_sound_enabled: true,
      ai_commit_message_enabled: false,
      ai_commit_message_cli: null,
      ai_commit_message_model: null,
      ai_resolver_enabled: false,
      ai_resolver_cli: null,
      ai_resolver_model: null,
      ai_resolver_strategy: "auto",
    },
  };
}

function makeGitDelta(workspaceId: string, branch: string, ahead = 0): AppStateDelta {
  return {
    domain: "workspace_git",
    workspace_id: workspaceId,
    git: {
      is_git: true,
      git_branch: branch,
      git_ahead: ahead,
      git_behind: 0,
      git_additions: 0,
      git_deletions: 0,
      git_changed_files: 0,
    },
  };
}

const portsDelta: AppStateDelta = {
  domain: "detected_ports",
  ports: [
    {
      port: 5173,
      pid: 42,
      process_name: "vite",
      workspace_id: null,
      label: null,
      source: null,
    },
  ],
};

describe("buildSessionWorkspaceIndex", () => {
  it("returns an empty Map for a null appState or no workspaces", () => {
    expect(buildSessionWorkspaceIndex(null).size).toBe(0);
    expect(buildSessionWorkspaceIndex(makeAppState([])).size).toBe(0);
  });

  it("walks nested split trees across multiple workspaces and surfaces", () => {
    const ws1 = makeWs({
      workspace_id: "ws-1",
      surfaces: [
        makeSurface(termPane("p1", "s1"), "sf-1a"),
        makeSurface(
          split(termPane("p2", "s2"), split(termPane("p3", "s3"), termPane("p5", "s5"))),
          "sf-1b",
        ),
      ],
    });
    const ws2 = makeWs({
      workspace_id: "ws-2",
      surfaces: [makeSurface(termPane("p4", "s4"))],
    });
    const index = buildSessionWorkspaceIndex(makeAppState([ws1, ws2]));
    expect(Object.fromEntries(index)).toEqual({
      s1: "ws-1",
      s2: "ws-1",
      s3: "ws-1",
      s5: "ws-1",
      s4: "ws-2",
    });
  });

  it("ignores browser and agent_chat panes (no session_id to index)", () => {
    const ws = makeWs({
      workspace_id: "ws-mixed",
      surfaces: [
        makeSurface(
          split(
            browserPane("p-browser"),
            chatPane("p-chat"),
            termPane("p-term", "s-term"),
          ),
        ),
      ],
    });
    const index = buildSessionWorkspaceIndex(makeAppState([ws]));
    expect(index.size).toBe(1);
    expect(index.get("s-term")).toBe("ws-mixed");
    expect(index.has("p-browser")).toBe(false);
    expect(index.has("p-chat")).toBe(false);
  });
});

describe("useAppStore.setAppState — structural sharing identity", () => {
  it("returns the previous snapshot ref when a deep-equal snapshot arrives", () => {
    const ws = makeWs({
      workspace_id: "ws-1",
      surfaces: [makeSurface(termPane("p1", "s1"))],
    });
    const a = makeAppState([ws]);
    useAppStore.setState({ appState: null });
    try {
      useAppStore.getState().setAppState(a);
      const first = useAppStore.getState().appState;
      expect(first).toBe(a);

      const clone = JSON.parse(JSON.stringify(a)) as AppStateSnapshot;
      expect(clone).not.toBe(a);
      useAppStore.getState().setAppState(clone);
      expect(useAppStore.getState().appState).toBe(first);
    } finally {
      useAppStore.setState({ appState: null });
    }
  });

  it("gives a new top ref but keeps unchanged workspace identity on change", () => {
    const wsA = makeWs({
      workspace_id: "ws-A",
      surfaces: [makeSurface(termPane("pa", "sa"))],
    });
    const wsB = makeWs({
      workspace_id: "ws-B",
      surfaces: [makeSurface(termPane("pb", "sb"))],
    });
    const first = makeAppState([wsA, wsB]);
    useAppStore.setState({ appState: null });
    try {
      useAppStore.getState().setAppState(first);
      const prev = useAppStore.getState().appState!;

      const changed = JSON.parse(JSON.stringify(first)) as AppStateSnapshot;
      changed.pane_statuses = { pa: "working" };
      useAppStore.getState().setAppState(changed);
      const next = useAppStore.getState().appState!;

      expect(next).not.toBe(prev);
      expect(next.workspaces).toBe(prev.workspaces);
      expect(next.workspaces[0]).toBe(prev.workspaces[0]);
      expect(next.workspaces[1]).toBe(prev.workspaces[1]);
      expect(next.pane_statuses).toEqual({ pa: "working" });
    } finally {
      useAppStore.setState({ appState: null });
    }
  });
});

describe("useAppStore — optimistic pending activation", () => {
  const wsA = makeWs({ workspace_id: "ws-A" });
  const wsB = makeWs({ workspace_id: "ws-B" });

  function reset(): void {
    useAppStore.setState({
      appState: null,
      pendingActiveWorkspaceId: null,
      pendingActivationAt: null,
      lastSeenRevision: 0,
    });
  }

  beforeEach(reset);
  afterEach(reset);

  it("prefers a pending id whose workspace is already in the snapshot", () => {
    const snapshot = makeAppState([wsA, wsB]);
    snapshot.active_workspace_id = "ws-A";
    useAppStore.setState({ appState: snapshot });

    expect(selectActiveWorkspaceId(useAppStore.getState())).toBe("ws-A");

    useAppStore.getState().beginPendingActivation("ws-B");

    expect(selectActiveWorkspaceId(useAppStore.getState())).toBe("ws-B");
    expect(useAppStore.getState().pendingActivationAt).not.toBeNull();
  });

  it("ignores a pending id the current snapshot knows nothing about", () => {
    const snapshot = makeAppState([wsA]);
    snapshot.active_workspace_id = "ws-A";
    useAppStore.setState({ appState: snapshot });
    useAppStore.getState().beginPendingActivation("ws-brand-new");

    expect(selectActiveWorkspaceId(useAppStore.getState())).toBe("ws-A");
  });

  it("clears the pending id when a snapshot confirms it", () => {
    useAppStore.getState().setAppState(makeAppState([wsA, wsB]));
    useAppStore.getState().beginPendingActivation("ws-B");

    const confirming = makeAppState([wsA, wsB]);
    confirming.active_workspace_id = "ws-B";
    useAppStore.getState().setAppState(confirming);

    expect(useAppStore.getState().pendingActiveWorkspaceId).toBeNull();
    expect(useAppStore.getState().pendingActivationAt).toBeNull();
    expect(selectActiveWorkspaceId(useAppStore.getState())).toBe("ws-B");
  });

  it("keeps the pending id while a non-confirming snapshot arrives", () => {
    const first = makeAppState([wsA, wsB]);
    first.active_workspace_id = "ws-A";
    useAppStore.getState().setAppState(first);
    useAppStore.getState().beginPendingActivation("ws-B");

    const background = makeAppState([wsA, wsB]);
    background.active_workspace_id = "ws-A";
    background.pane_statuses = { "pane-x": "working" };
    useAppStore.getState().setAppState(background);

    expect(useAppStore.getState().pendingActiveWorkspaceId).toBe("ws-B");
    expect(selectActiveWorkspaceId(useAppStore.getState())).toBe("ws-B");
    expect(useAppStore.getState().appState!.pane_statuses).toEqual({
      "pane-x": "working",
    });
  });

  it("clearPendingActivation rolls selection back to the snapshot", () => {
    const snapshot = makeAppState([wsA, wsB]);
    snapshot.active_workspace_id = "ws-A";
    useAppStore.setState({ appState: snapshot });
    useAppStore.getState().beginPendingActivation("ws-B");
    expect(selectActiveWorkspaceId(useAppStore.getState())).toBe("ws-B");

    useAppStore.getState().clearPendingActivation("ws-B");

    expect(useAppStore.getState().pendingActiveWorkspaceId).toBeNull();
    expect(selectActiveWorkspaceId(useAppStore.getState())).toBe("ws-A");
  });

  it("clearPendingActivation scoped to another id leaves the newer selection", () => {
    useAppStore.setState({ appState: makeAppState([wsA, wsB]) });
    useAppStore.getState().beginPendingActivation("ws-B");

    useAppStore.getState().clearPendingActivation("ws-A");

    expect(useAppStore.getState().pendingActiveWorkspaceId).toBe("ws-B");
  });
});

describe("useAppStore.setAppState — snapshot revision ordering", () => {
  const wsA = makeWs({ workspace_id: "ws-A" });
  const wsB = makeWs({ workspace_id: "ws-B" });

  function reset(): void {
    useAppStore.setState({
      appState: null,
      pendingActiveWorkspaceId: null,
      pendingActivationAt: null,
      lastSeenRevision: 0,
    });
  }

  beforeEach(reset);
  afterEach(reset);

  it("tracks the highest applied revision", () => {
    const first = makeAppState([wsA]);
    first.snapshot_revision = 7;
    useAppStore.getState().setAppState(first);
    expect(useAppStore.getState().lastSeenRevision).toBe(7);

    const second = makeAppState([wsA, wsB]);
    second.snapshot_revision = 8;
    useAppStore.getState().setAppState(second);
    expect(useAppStore.getState().lastSeenRevision).toBe(8);
    expect(useAppStore.getState().appState!.workspaces).toHaveLength(2);
  });

  it("drops a snapshot at or below the applied revision", () => {
    const applied = makeAppState([wsA, wsB]);
    applied.active_workspace_id = "ws-B";
    applied.snapshot_revision = 10;
    useAppStore.getState().setAppState(applied);

    const stale = makeAppState([wsA, wsB]);
    stale.active_workspace_id = "ws-A";
    stale.snapshot_revision = 9;
    useAppStore.getState().setAppState(stale);

    expect(useAppStore.getState().appState!.active_workspace_id).toBe("ws-B");
    expect(useAppStore.getState().lastSeenRevision).toBe(10);

    const duplicate = makeAppState([wsA, wsB]);
    duplicate.active_workspace_id = "ws-A";
    duplicate.snapshot_revision = 10;
    useAppStore.getState().setAppState(duplicate);
    expect(useAppStore.getState().appState!.active_workspace_id).toBe("ws-B");
  });

  it("always applies an unrevisioned snapshot", () => {
    const applied = makeAppState([wsA, wsB]);
    applied.snapshot_revision = 10;
    useAppStore.getState().setAppState(applied);

    const unrevisioned = makeAppState([wsA, wsB]);
    unrevisioned.active_workspace_id = "ws-B";
    useAppStore.getState().setAppState(unrevisioned);

    expect(useAppStore.getState().appState!.active_workspace_id).toBe("ws-B");
    expect(useAppStore.getState().lastSeenRevision).toBe(10);
  });

  it("does not let a stale snapshot cancel a pending activation", () => {
    const applied = makeAppState([wsA, wsB]);
    applied.active_workspace_id = "ws-A";
    applied.snapshot_revision = 4;
    useAppStore.getState().setAppState(applied);
    useAppStore.getState().beginPendingActivation("ws-B");

    const stale = makeAppState([wsA, wsB]);
    stale.active_workspace_id = "ws-B";
    stale.snapshot_revision = 3;
    useAppStore.getState().setAppState(stale);

    expect(useAppStore.getState().pendingActiveWorkspaceId).toBe("ws-B");
    expect(useAppStore.getState().appState!.active_workspace_id).toBe("ws-A");
  });
});

describe("useAppStore — a backend restart resets the revision baseline", () => {
  const wsA = makeWs({ workspace_id: "ws-A" });
  const wsB = makeWs({ workspace_id: "ws-B" });

  function reset(): void {
    useAppStore.setState({
      appState: null,
      pendingActiveWorkspaceId: null,
      pendingActivationAt: null,
      lastSeenRevision: 0,
      backendInstance: null,
      resyncInFlight: false,
      resyncRequestId: 0,
      deltaBuffer: new Map(),
      gapWindowId: 0,
    });
  }

  function seed(revision: number, instance: string): void {
    const snapshot = makeAppState([wsA, wsB]);
    snapshot.snapshot_revision = revision;
    snapshot.snapshot_instance = instance;
    useAppStore.getState().setAppState(snapshot);
  }

  beforeEach(reset);
  afterEach(reset);

  it("adopts the instance that stamped the snapshot", () => {
    seed(500, "instance-1");
    expect(useAppStore.getState().backendInstance).toBe("instance-1");
    expect(useAppStore.getState().lastSeenRevision).toBe(500);
  });

  it("applies a low-revision snapshot from a NEW instance instead of dropping it", () => {
    seed(500, "instance-1");

    const reseeded = makeAppState([wsA, wsB]);
    reseeded.active_workspace_id = "ws-B";
    reseeded.snapshot_revision = 3;
    reseeded.snapshot_instance = "instance-2";
    useAppStore.getState().setAppState(reseeded);

    const state = useAppStore.getState();
    expect(state.appState!.active_workspace_id).toBe("ws-B");
    expect(state.lastSeenRevision).toBe(3);
    expect(state.backendInstance).toBe("instance-2");
  });

  it("still drops a stale snapshot from the SAME instance", () => {
    seed(500, "instance-1");

    const stale = makeAppState([wsA, wsB]);
    stale.active_workspace_id = "ws-B";
    stale.snapshot_revision = 499;
    stale.snapshot_instance = "instance-1";
    useAppStore.getState().setAppState(stale);

    expect(useAppStore.getState().appState!.active_workspace_id).toBe("ws-A");
    expect(useAppStore.getState().lastSeenRevision).toBe(500);
  });

  it("discards deltas buffered against the dead instance's counter", () => {
    seed(500, "instance-1");
    useAppStore.getState().applyAppStateDelta(505, portsDelta, "instance-1");
    expect(useAppStore.getState().deltaBuffer.size).toBe(1);
    expect(useAppStore.getState().gapWindowId).not.toBe(0);

    const reseeded = makeAppState([wsA, wsB]);
    reseeded.snapshot_revision = 2;
    reseeded.snapshot_instance = "instance-2";
    useAppStore.getState().setAppState(reseeded);

    const state = useAppStore.getState();
    expect(state.deltaBuffer.size).toBe(0);
    expect(state.gapWindowId).toBe(0);
    expect(state.lastSeenRevision).toBe(2);
  });

  it("a delta from a new instance opens a resync rather than patching a dead baseline", () => {
    seed(500, "instance-1");
    const before = useAppStore.getState().appState;

    useAppStore.getState().applyAppStateDelta(1, portsDelta, "instance-2");

    const state = useAppStore.getState();
    expect(state.appState).toBe(before);
    expect(state.resyncInFlight).toBe(true);
    expect(state.resyncRequestId).toBe(1);
    expect(state.lastSeenRevision).toBe(0);
    expect(state.deltaBuffer.size).toBe(0);
  });

  it("leaves the baseline alone for an unstamped snapshot", () => {
    seed(500, "instance-1");

    const unstamped = makeAppState([wsA, wsB]);
    unstamped.active_workspace_id = "ws-B";
    useAppStore.getState().setAppState(unstamped);

    const state = useAppStore.getState();
    expect(state.appState!.active_workspace_id).toBe("ws-B");
    expect(state.lastSeenRevision).toBe(500);
    expect(state.backendInstance).toBe("instance-1");
  });

  it("the first stamped snapshot is not a restart", () => {
    const first = makeAppState([wsA]);
    first.snapshot_revision = 9;
    first.snapshot_instance = "instance-1";
    useAppStore.getState().setAppState(first);

    expect(useAppStore.getState().lastSeenRevision).toBe(9);
    expect(useAppStore.getState().resyncRequestId).toBe(0);
  });
});

describe("getSessionWorkspaceId", () => {
  it("reads the cached index from useAppStore.getState()", () => {
    const ws = makeWs({
      workspace_id: "ws-A",
      surfaces: [makeSurface(termPane("pane-x", "sess-x"))],
    });
    useAppStore.setState({ appState: makeAppState([ws]) });
    try {
      expect(getSessionWorkspaceId("sess-x")).toBe("ws-A");
      expect(getSessionWorkspaceId("missing")).toBeNull();
      useAppStore.setState({ appState: null });
      expect(getSessionWorkspaceId("sess-x")).toBeNull();
    } finally {
      useAppStore.setState({ appState: null });
    }
  });
});

describe("applyDeltaToSnapshot", () => {
  const surfacesA = [makeSurface(termPane("p1", "s1"))];
  const wsA = makeWs({ workspace_id: "ws-A", git_branch: "main", surfaces: surfacesA });
  const wsB = makeWs({ workspace_id: "ws-B", git_branch: "other" });

  it("replaces only the named workspace and keeps every other reference", () => {
    const before = makeAppState([wsA, wsB]);
    const after = applyDeltaToSnapshot(before, makeGitDelta("ws-A", "feature", 2), 9);

    expect(after).not.toBe(before);
    expect(after.workspaces).not.toBe(before.workspaces);
    expect(after.workspaces[1]).toBe(before.workspaces[1]);
    expect(after.workspaces[0]).not.toBe(before.workspaces[0]);
    expect(after.workspaces[0].git_branch).toBe("feature");
    expect(after.workspaces[0].git_ahead).toBe(2);
    expect(after.workspaces[0].surfaces).toBe(surfacesA);
    expect(after.pane_statuses).toBe(before.pane_statuses);
    expect(after.detected_ports).toBe(before.detected_ports);
    expect(after.config).toBe(before.config);
    expect(after.snapshot_revision).toBe(9);
    expect(before.workspaces[0].git_branch).toBe("main");
  });

  it("returns the same snapshot for a no-op delta", () => {
    const before = makeAppState([wsA]);
    const after = applyDeltaToSnapshot(
      before,
      { domain: "detected_ports", ports: before.detected_ports },
      4,
    );
    expect(after).toBe(before);
  });

  it("ignores a delta for a workspace it doesn't have", () => {
    const before = makeAppState([wsA]);
    expect(applyDeltaToSnapshot(before, makeGitDelta("ws-gone", "x"), 5)).toBe(before);
  });

  it("sets and clears a pane status without touching the workspaces", () => {
    const before = makeAppState([wsA]);
    const set = applyDeltaToSnapshot(
      before,
      { domain: "pane_status", pane_id: "pane-1", status: "working" },
      1,
    );
    expect(set.pane_statuses).toEqual({ "pane-1": "working" });
    expect(set.workspaces).toBe(before.workspaces);
    expect(before.pane_statuses).toEqual({});

    const cleared = applyDeltaToSnapshot(
      set,
      { domain: "pane_status", pane_id: "pane-1", status: null },
      2,
    );
    expect(cleared.pane_statuses).toEqual({});
    expect(cleared.workspaces).toBe(before.workspaces);

    expect(
      applyDeltaToSnapshot(
        cleared,
        { domain: "pane_status", pane_id: "pane-1", status: null },
        3,
      ),
    ).toBe(cleared);
  });

  it("swaps the whole detected-ports array", () => {
    const before = makeAppState([wsA]);
    const ports = [
      {
        port: 5173,
        pid: 42,
        process_name: "vite",
        workspace_id: null,
        label: null,
        source: null,
      },
    ];
    const after = applyDeltaToSnapshot(
      before,
      { domain: "detected_ports", ports },
      6,
    );
    expect(after.detected_ports).toBe(ports);
    expect(after.workspaces).toBe(before.workspaces);
  });
});

describe("useAppStore — delta ordering and gap recovery", () => {
  const wsA = makeWs({ workspace_id: "ws-A" });
  const wsB = makeWs({ workspace_id: "ws-B" });

  const gitDelta = makeGitDelta("ws-A", "feature", 1);
  const staleGitDelta = makeGitDelta("ws-A", "stale", 1);

  function reset(): void {
    useAppStore.setState({
      appState: null,
      pendingActiveWorkspaceId: null,
      pendingActivationAt: null,
      lastSeenRevision: 0,
      resyncInFlight: false,
      resyncRequestId: 0,
      deltaBuffer: new Map(),
      gapWindowId: 0,
    });
  }

  function seed(revision: number): void {
    const snapshot = makeAppState([wsA, wsB]);
    snapshot.snapshot_revision = revision;
    useAppStore.getState().setAppState(snapshot);
  }

  beforeEach(reset);
  afterEach(reset);

  it("applies a contiguous delta and advances the revision", () => {
    seed(10);
    useAppStore.getState().applyAppStateDelta(11, gitDelta);
    const state = useAppStore.getState();
    expect(state.lastSeenRevision).toBe(11);
    expect(state.appState!.workspaces[0].git_branch).toBe("feature");
    expect(state.resyncRequestId).toBe(0);
  });

  it("drops a delta that lost the race to a newer snapshot", () => {
    seed(10);
    const applied = useAppStore.getState().appState;
    useAppStore.getState().applyAppStateDelta(10, gitDelta);
    expect(useAppStore.getState().appState).toBe(applied);
    expect(useAppStore.getState().lastSeenRevision).toBe(10);
    expect(useAppStore.getState().resyncRequestId).toBe(0);
  });

  it("buffers a small forward gap instead of resyncing on the spot", () => {
    seed(10);
    const applied = useAppStore.getState().appState;
    useAppStore.getState().applyAppStateDelta(13, gitDelta);

    const state = useAppStore.getState();
    expect(state.resyncInFlight).toBe(false);
    expect(state.resyncRequestId).toBe(0);
    expect(state.gapWindowId).not.toBe(0);
    expect(state.appState).toBe(applied);
    expect(state.lastSeenRevision).toBe(10);
  });

  it("applies a buffered delta once the revision before it arrives", () => {
    seed(10);
    useAppStore.getState().applyAppStateDelta(12, gitDelta);
    useAppStore.getState().applyAppStateDelta(11, portsDelta);

    const state = useAppStore.getState();
    expect(state.lastSeenRevision).toBe(12);
    expect(state.appState!.workspaces[0].git_branch).toBe("feature");
    expect(state.gapWindowId).toBe(0);
    expect(state.resyncRequestId).toBe(0);
  });

  it("lets a snapshot inside the window close the gap and replay above it", () => {
    seed(10);
    useAppStore.getState().applyAppStateDelta(12, gitDelta);
    seed(11);

    const state = useAppStore.getState();
    expect(state.lastSeenRevision).toBe(12);
    expect(state.appState!.workspaces[0].git_branch).toBe("feature");
    expect(state.gapWindowId).toBe(0);
    expect(state.resyncInFlight).toBe(false);
    expect(state.resyncRequestId).toBe(0);
  });

  it("opens exactly one resync when the reorder window expires", () => {
    seed(10);
    useAppStore.getState().applyAppStateDelta(13, gitDelta);
    const { gapWindowId } = useAppStore.getState();

    useAppStore.getState().expireGapWindow(gapWindowId);
    expect(useAppStore.getState().resyncInFlight).toBe(true);
    expect(useAppStore.getState().resyncRequestId).toBe(1);
    expect(useAppStore.getState().gapWindowId).toBe(0);

    useAppStore.getState().expireGapWindow(gapWindowId);
    expect(useAppStore.getState().resyncRequestId).toBe(1);
  });

  it("buffers deltas while a resync is in flight and stays single-flight", () => {
    seed(10);
    useAppStore.getState().requestResync();
    const baseline = useAppStore.getState().appState;

    useAppStore.getState().applyAppStateDelta(11, gitDelta);
    useAppStore.getState().applyAppStateDelta(12, portsDelta);
    useAppStore.getState().requestResync();

    const state = useAppStore.getState();
    expect(state.appState).toBe(baseline);
    expect(state.resyncRequestId).toBe(1);
    expect(state.deltaBuffer.size).toBe(2);
  });

  it("replays deltas above the resync baseline and discards those below it", () => {
    seed(10);
    useAppStore.getState().requestResync();
    useAppStore.getState().applyAppStateDelta(11, staleGitDelta);
    useAppStore.getState().applyAppStateDelta(13, gitDelta);

    seed(12);
    useAppStore.getState().endResync();

    const state = useAppStore.getState();
    expect(state.lastSeenRevision).toBe(13);
    expect(state.appState!.workspaces[0].git_branch).toBe("feature");
    expect(state.deltaBuffer.size).toBe(0);
  });

  it("does not strand buffered deltas when the resync fetch fails", () => {
    seed(10);
    useAppStore.getState().requestResync();
    useAppStore.getState().applyAppStateDelta(11, gitDelta);
    useAppStore.getState().endResync();

    const state = useAppStore.getState();
    expect(state.lastSeenRevision).toBe(11);
    expect(state.appState!.workspaces[0].git_branch).toBe("feature");
    expect(state.deltaBuffer.size).toBe(0);
    expect(state.gapWindowId).toBe(0);
  });

  it("reopens a reorder window for deltas a failed resync left behind", () => {
    seed(10);
    useAppStore.getState().requestResync();
    useAppStore.getState().applyAppStateDelta(13, gitDelta);
    useAppStore.getState().endResync();

    const state = useAppStore.getState();
    expect(state.lastSeenRevision).toBe(10);
    expect(state.deltaBuffer.size).toBe(1);
    expect(state.gapWindowId).not.toBe(0);
  });

  it("abandons the buffer for a resync once it overflows", () => {
    seed(10);
    for (let i = 0; i <= DELTA_BUFFER_LIMIT; i++) {
      useAppStore.getState().applyAppStateDelta(12 + i, gitDelta);
    }

    const state = useAppStore.getState();
    expect(state.deltaBuffer.size).toBe(0);
    expect(state.resyncInFlight).toBe(true);
    expect(state.resyncRequestId).toBe(1);
    expect(state.gapWindowId).toBe(0);
  });

  it("resumes applying deltas once the resync snapshot rebases the baseline", () => {
    seed(10);
    useAppStore.getState().applyAppStateDelta(13, gitDelta);
    useAppStore.getState().expireGapWindow(useAppStore.getState().gapWindowId);
    seed(20);
    useAppStore.getState().endResync();

    useAppStore.getState().applyAppStateDelta(21, gitDelta);
    const state = useAppStore.getState();
    expect(state.lastSeenRevision).toBe(21);
    expect(state.appState!.workspaces[0].git_branch).toBe("feature");
  });

  it("reopens the resync when a rejected fetch left the baseline behind", () => {
    seed(10);
    useAppStore.getState().applyAppStateDelta(13, gitDelta);
    useAppStore.getState().expireGapWindow(useAppStore.getState().gapWindowId);
    useAppStore.getState().endResync();

    useAppStore.getState().applyAppStateDelta(14, gitDelta);
    useAppStore.getState().expireGapWindow(useAppStore.getState().gapWindowId);
    expect(useAppStore.getState().resyncRequestId).toBe(2);
  });

  it("never clobbers an optimistic pending selection", () => {
    seed(10);
    useAppStore.getState().beginPendingActivation("ws-B");
    useAppStore.getState().applyAppStateDelta(11, gitDelta);

    const state = useAppStore.getState();
    expect(state.pendingActiveWorkspaceId).toBe("ws-B");
    expect(selectActiveWorkspaceId(state)).toBe("ws-B");
    expect(state.appState!.active_workspace_id).toBe("ws-A");
  });

  it("ignores deltas before the first snapshot", () => {
    useAppStore.getState().applyAppStateDelta(1, gitDelta);
    const state = useAppStore.getState();
    expect(state.appState).toBeNull();
    expect(state.resyncRequestId).toBe(0);
  });
});

describe("applyDeltaToSnapshot — active_workspace", () => {
  function activation(
    overrides: Partial<ActiveWorkspaceDelta> = {},
  ): ActiveWorkspaceDelta {
    return {
      domain: "active_workspace",
      workspace_id: "ws-B",
      previous_workspace_id: "ws-A",
      last_visited_at: 2_000,
      previous_last_visited_at: 1_500,
      cleared_review_pane_ids: [],
      ...overrides,
    };
  }

  function threeWorkspaces(): AppStateSnapshot {
    const wsA = makeWs({
      workspace_id: "ws-A",
      last_visited_at: 1_000,
      surfaces: [makeSurface(termPane("pa", "sa"))],
    });
    const wsB = makeWs({
      workspace_id: "ws-B",
      notification_count: 3,
      last_visited_at: 500,
      surfaces: [makeSurface(split(chatPane("pb1"), termPane("pb2", "sb")))],
    });
    const wsC = makeWs({
      workspace_id: "ws-C",
      surfaces: [makeSurface(browserPane("pc"))],
    });
    const snapshot = makeAppState([wsA, wsB, wsC]);
    snapshot.pane_statuses = { pb1: "review", pb2: "working", pc: "review" };
    snapshot.notifications = [
      {
        notification_id: "n1",
        workspace_id: "ws-B",
        pane_id: null,
        session_id: null,
        level: "info",
        message: "b",
        read: false,
        created_at_ms: 1,
      },
      {
        notification_id: "n2",
        workspace_id: "ws-C",
        pane_id: null,
        session_id: null,
        level: "info",
        message: "c",
        read: false,
        created_at_ms: 2,
      },
      {
        notification_id: "n3",
        workspace_id: "ws-B",
        pane_id: null,
        session_id: null,
        level: "attention",
        message: "already read",
        read: true,
        created_at_ms: 3,
      },
    ];
    return snapshot;
  }

  it("moves the active id and patches exactly what the backend mutates", () => {
    const before = threeWorkspaces();
    const after = applyDeltaToSnapshot(
      before,
      activation({ cleared_review_pane_ids: ["pb1"] }),
      42,
    );

    expect(after).not.toBe(before);
    expect(after.active_workspace_id).toBe("ws-B");
    expect(after.snapshot_revision).toBe(42);
    expect(after.workspaces[1].last_visited_at).toBe(2_000);
    expect(after.workspaces[1].notification_count).toBe(0);
    expect(after.workspaces[0].last_visited_at).toBe(1_500);
    expect(after.pane_statuses).toEqual({ pb2: "working", pc: "review" });
    expect(after.notifications.map((n) => n.read)).toEqual([true, false, true]);
    expect(before.active_workspace_id).toBe("ws-A");
    expect(before.workspaces[1].notification_count).toBe(3);
    expect(before.pane_statuses.pb1).toBe("review");
    expect(before.notifications[0].read).toBe(false);
  });

  it("keeps every reference the switch does not touch", () => {
    const before = threeWorkspaces();
    const after = applyDeltaToSnapshot(before, activation(), 42);

    expect(after.workspaces[2]).toBe(before.workspaces[2]);
    expect(after.workspaces[0]).not.toBe(before.workspaces[0]);
    expect(after.workspaces[1]).not.toBe(before.workspaces[1]);
    expect(after.workspaces[1].surfaces).toBe(before.workspaces[1].surfaces);
    expect(after.workspaces[0].surfaces).toBe(before.workspaces[0].surfaces);
    expect(after.pane_statuses).toBe(before.pane_statuses);
    expect(after.notifications).not.toBe(before.notifications);
    expect(after.notifications[1]).toBe(before.notifications[1]);
    expect(after.notifications[2]).toBe(before.notifications[2]);
    expect(after.detected_ports).toBe(before.detected_ports);
    expect(after.terminal_sessions).toBe(before.terminal_sessions);
    expect(after.config).toBe(before.config);
  });

  it("does not touch the previous workspace when its stamp is null or it is the target", () => {
    const before = threeWorkspaces();
    const noPrevStamp = applyDeltaToSnapshot(
      before,
      activation({ previous_last_visited_at: null }),
      42,
    );
    expect(noPrevStamp.workspaces[0]).toBe(before.workspaces[0]);

    const reactivate = applyDeltaToSnapshot(
      before,
      activation({
        workspace_id: "ws-A",
        previous_workspace_id: "ws-A",
        previous_last_visited_at: 999,
        last_visited_at: 3_000,
      }),
      42,
    );
    expect(reactivate.active_workspace_id).toBe("ws-A");
    expect(reactivate.workspaces[0].last_visited_at).toBe(3_000);
  });

  it("tolerates a previous workspace that has since been closed", () => {
    const before = threeWorkspaces();
    const after = applyDeltaToSnapshot(
      before,
      activation({ previous_workspace_id: "ws-gone" }),
      42,
    );
    expect(after.active_workspace_id).toBe("ws-B");
    expect(after.workspaces[0]).toBe(before.workspaces[0]);
  });

  it("returns the same snapshot when nothing would change", () => {
    const before = threeWorkspaces();
    before.active_workspace_id = "ws-B";
    before.workspaces[1] = {
      ...before.workspaces[1],
      notification_count: 0,
      last_visited_at: 2_000,
    };
    before.notifications = before.notifications.map((n) =>
      n.workspace_id === "ws-B" ? { ...n, read: true } : n,
    );
    const after = applyDeltaToSnapshot(
      before,
      activation({
        previous_workspace_id: "ws-B",
        previous_last_visited_at: 2_000,
        cleared_review_pane_ids: ["not-a-pane"],
      }),
      42,
    );
    expect(after).toBe(before);
  });

  it("ignores an activation for a workspace the snapshot does not have yet", () => {
    const before = threeWorkspaces();
    const after = applyDeltaToSnapshot(
      before,
      activation({ workspace_id: "ws-new" }),
      42,
    );
    expect(after).toBe(before);
  });

  it("leaves the snapshot untouched for an unknown domain (older-frontend path)", () => {
    const before = threeWorkspaces();
    const unknown = { domain: "from_the_future", payload: 1 } as unknown as AppStateDelta;
    expect(applyDeltaToSnapshot(before, unknown, 42)).toBe(before);
  });
});

describe("useAppStore.applyAppStateDelta — activation confirms the pending id", () => {
  const wsA = makeWs({ workspace_id: "ws-A" });
  const wsB = makeWs({ workspace_id: "ws-B" });
  const wsC = makeWs({ workspace_id: "ws-C" });

  function activation(
    workspaceId: string,
    previousId: string | null = "ws-A",
  ): AppStateDelta {
    return {
      domain: "active_workspace",
      workspace_id: workspaceId,
      previous_workspace_id: previousId,
      last_visited_at: 1,
      previous_last_visited_at: previousId === null ? null : 1,
      cleared_review_pane_ids: [],
    };
  }

  function reset(): void {
    useAppStore.setState({
      appState: null,
      pendingActiveWorkspaceId: null,
      pendingActivationAt: null,
      lastSeenRevision: 0,
      backendInstance: null,
      resyncInFlight: false,
      resyncRequestId: 0,
      deltaBuffer: new Map(),
      gapWindowId: 0,
    });
  }

  function seed(revision: number): void {
    const snapshot = makeAppState([wsA, wsB, wsC]);
    snapshot.snapshot_revision = revision;
    useAppStore.getState().setAppState(snapshot);
  }

  beforeEach(reset);
  afterEach(reset);

  it("clears the pending id when the activation delta lands in order", () => {
    seed(10);
    useAppStore.getState().beginPendingActivation("ws-B");
    useAppStore.getState().applyAppStateDelta(11, activation("ws-B"));

    const state = useAppStore.getState();
    expect(state.appState!.active_workspace_id).toBe("ws-B");
    expect(state.pendingActiveWorkspaceId).toBeNull();
    expect(state.pendingActivationAt).toBeNull();
    expect(state.lastSeenRevision).toBe(11);
    expect(selectActiveWorkspaceId(state)).toBe("ws-B");
  });

  it("rapid A→B→C: B's delta moves the snapshot but does not clear a pending C", () => {
    seed(10);
    useAppStore.getState().beginPendingActivation("ws-B");
    useAppStore.getState().beginPendingActivation("ws-C");
    useAppStore.getState().applyAppStateDelta(11, activation("ws-B"));

    let state = useAppStore.getState();
    expect(state.appState!.active_workspace_id).toBe("ws-B");
    expect(state.pendingActiveWorkspaceId).toBe("ws-C");
    expect(selectActiveWorkspaceId(state)).toBe("ws-C");

    useAppStore.getState().applyAppStateDelta(12, activation("ws-C", "ws-B"));
    state = useAppStore.getState();
    expect(state.appState!.active_workspace_id).toBe("ws-C");
    expect(state.pendingActiveWorkspaceId).toBeNull();
  });

  it("a stale activation delta neither moves the snapshot nor clears the pending id", () => {
    seed(10);
    useAppStore.getState().beginPendingActivation("ws-B");
    useAppStore.getState().applyAppStateDelta(10, activation("ws-B"));

    const state = useAppStore.getState();
    expect(state.appState!.active_workspace_id).toBe("ws-A");
    expect(state.pendingActiveWorkspaceId).toBe("ws-B");
  });

  it("an activation buffered behind a reorder gap confirms once the gap closes", () => {
    seed(10);
    useAppStore.getState().beginPendingActivation("ws-B");
    useAppStore.getState().applyAppStateDelta(12, activation("ws-B"));
    expect(useAppStore.getState().pendingActiveWorkspaceId).toBe("ws-B");
    expect(useAppStore.getState().appState!.active_workspace_id).toBe("ws-A");

    const snapshot = makeAppState([wsA, wsB, wsC]);
    snapshot.snapshot_revision = 11;
    useAppStore.getState().setAppState(snapshot);

    const state = useAppStore.getState();
    expect(state.lastSeenRevision).toBe(12);
    expect(state.appState!.active_workspace_id).toBe("ws-B");
    expect(state.pendingActiveWorkspaceId).toBeNull();
    expect(state.gapWindowId).toBe(0);
  });

  it("an unknown domain still advances the revision so the heartbeat can resync", () => {
    seed(10);
    const before = useAppStore.getState().appState;
    const unknown = { domain: "from_the_future" } as unknown as AppStateDelta;
    useAppStore.getState().applyAppStateDelta(11, unknown);
    const state = useAppStore.getState();
    expect(state.appState).toBe(before);
    expect(state.lastSeenRevision).toBe(11);
    expect(state.resyncRequestId).toBe(0);
  });

  it("an older backend's full confirming snapshot still confirms (compat)", () => {
    seed(10);
    useAppStore.getState().beginPendingActivation("ws-B");
    const snapshot = makeAppState([wsA, wsB, wsC]);
    snapshot.active_workspace_id = "ws-B";
    snapshot.snapshot_revision = 11;
    useAppStore.getState().setAppState(snapshot);
    const state = useAppStore.getState();
    expect(state.appState!.active_workspace_id).toBe("ws-B");
    expect(state.pendingActiveWorkspaceId).toBeNull();
  });
});

describe("confirmsPending", () => {
  it("only an exact id match confirms", () => {
    expect(
      confirmsPending({ pendingActiveWorkspaceId: "ws-B" }, { active_workspace_id: "ws-B" }),
    ).toBe(true);
    expect(
      confirmsPending({ pendingActiveWorkspaceId: "ws-C" }, { active_workspace_id: "ws-B" }),
    ).toBe(false);
    expect(
      confirmsPending({ pendingActiveWorkspaceId: null }, { active_workspace_id: "ws-B" }),
    ).toBe(false);
  });
});

describe("findWorkspaceIdForPane", () => {
  const snapshot = makeAppState([
    makeWs({
      workspace_id: "ws-A",
      surfaces: [makeSurface(split(chatPane("pa1"), termPane("pa2", "sa")))],
    }),
    makeWs({
      workspace_id: "ws-B",
      surfaces: [
        makeSurface(browserPane("pb1"), "sf-1"),
        makeSurface(termPane("pb2", "sb"), "sf-2"),
      ],
    }),
  ]);

  it("resolves leaf and split panes across workspaces and surfaces", () => {
    const state = { appState: snapshot };
    expect(findWorkspaceIdForPane(state, "pa1")).toBe("ws-A");
    expect(findWorkspaceIdForPane(state, "pa2")).toBe("ws-A");
    expect(findWorkspaceIdForPane(state, "pb1")).toBe("ws-B");
    expect(findWorkspaceIdForPane(state, "pb2")).toBe("ws-B");
    expect(findWorkspaceIdForPane(state, "split-pa1-pa2")).toBe("ws-A");
  });

  it("returns null for an unknown pane or no snapshot", () => {
    expect(findWorkspaceIdForPane({ appState: snapshot }, "nope")).toBeNull();
    expect(findWorkspaceIdForPane({ appState: null }, "pa1")).toBeNull();
  });
});

describe("remote workspace selection", () => {
  const remoteWindow = window as Window & { __CODEMUX_REMOTE__?: boolean };
  beforeEach(() => {
    remoteWindow.__CODEMUX_REMOTE__ = true;
    localStorage.clear();
    useAppStore.setState({
      appState: null, remoteActiveWorkspaceId: null,
      pendingActiveWorkspaceId: null, pendingActivationAt: null,
      lastSeenRevision: 0, backendInstance: null, deltaBuffer: new Map(),
      resyncInFlight: false, gapWindowId: 0,
    });
  });
  afterEach(() => {
    delete remoteWindow.__CODEMUX_REMOTE__;
    localStorage.clear();
  });
  const snapshot = (active: string, revision: number, ids = ["desktop", "phone", "tablet"]) => ({
    ...makeAppState(ids.map((workspace_id) => makeWs({ workspace_id }))),
    active_workspace_id: active, snapshot_revision: revision, snapshot_instance: "host-1",
  });
  const selected = () => selectActiveWorkspaceId(useAppStore.getState());

  it("seeds once, keeps the shared snapshot, and ignores desktop snapshots and deltas", () => {
    useAppStore.getState().setAppState(snapshot("desktop", 1));
    expect(selected()).toBe("desktop");
    useAppStore.getState().setRemoteActiveWorkspace("phone");
    useAppStore.getState().setAppState(snapshot("tablet", 2));
    expect(selected()).toBe("phone");
    expect(useAppStore.getState().appState?.active_workspace_id).toBe("tablet");
    useAppStore.getState().applyAppStateDelta(3, {
      domain: "active_workspace", workspace_id: "desktop", previous_workspace_id: "tablet",
      last_visited_at: 100, previous_last_visited_at: 100, cleared_review_pane_ids: [],
    }, "host-1");
    expect(selected()).toBe("phone");
    expect(useAppStore.getState().appState?.active_workspace_id).toBe("desktop");
  });

  it("restores locally persisted selection and keeps it across backend restarts", () => {
    useAppStore.getState().setAppState(snapshot("desktop", 8));
    useAppStore.getState().setRemoteActiveWorkspace("phone");
    useAppStore.setState({ appState: null, remoteActiveWorkspaceId: null, lastSeenRevision: 0 });
    useAppStore.getState().setAppState(snapshot("tablet", 9));
    expect(selected()).toBe("phone");
    useAppStore.getState().setAppState({ ...snapshot("desktop", 1), snapshot_instance: "host-2" });
    expect(selected()).toBe("phone");
  });

  it("falls back only when its selected workspace disappears", () => {
    useAppStore.getState().setAppState(snapshot("desktop", 1));
    useAppStore.getState().setRemoteActiveWorkspace("phone");
    useAppStore.getState().setAppState(snapshot("tablet", 2, ["phone", "tablet"]));
    expect(selected()).toBe("phone");
    useAppStore.getState().setAppState(snapshot("tablet", 3, ["tablet"]));
    expect(selected()).toBe("tablet");
    useAppStore.getState().setAppState(snapshot("", 4, []));
    expect(selected()).toBe("");
  });

  it("does not let a desktop delta confirm an in-flight remote activation", () => {
    useAppStore.getState().setAppState(snapshot("desktop", 1));
    useAppStore.getState().beginPendingActivation("phone");
    useAppStore.getState().setAppState(snapshot("phone", 2));
    expect(useAppStore.getState().pendingActiveWorkspaceId).toBe("phone");
    useAppStore.getState().clearPendingActivation("phone");
    expect(selected()).toBe("desktop");
  });
});
