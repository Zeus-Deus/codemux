import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetSidebarViewStoreForTests, useSidebarViewStore } from "@/components/layout/sidebar-view-store";
import { remoteWorkspaces } from "@/environments/remote-workspaces";
import { useEnvironmentsStore, type EnvironmentView } from "@/environments/store";
import { useAppStore } from "@/stores/app-store";
import { useSidebarDensityStore } from "@/stores/sidebar-density-store";
import { __resetSidebarInboxStoreForTests, useSidebarInboxStore } from "@/stores/sidebar-inbox-store";
import type { AppStateSnapshot, PaneStatus, WorkspaceSnapshot } from "@/tauri/types";
import {
  canJumpToNextNeedsYou,
  jumpToNextNeedsYou,
  needsYouWorkspaceIds,
  nextNeedsYouTarget,
  remoteNeedsYouWorkspaceIds,
  trackRemoteNeedsYou,
} from "./needs-you";

const activate = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@/lib/perf/instrumented-activate", () => ({
  activateWorkspaceInteraction: activate,
}));
vi.mock("@/tauri/commands", { spy: true });
import { dbSetUiState } from "@/tauri/commands";

const ws = (id: string) =>
  ({
    workspace_id: id,
    surfaces: [{ surface_id: `s-${id}`, root: { kind: "terminal", pane_id: `p-${id}` } }],
  }) as unknown as WorkspaceSnapshot;

describe("needsYouWorkspaceIds", () => {
  const workspaces = ["a", "b", "c", "d"].map(ws);
  const statuses: Record<string, PaneStatus> = {
    "p-a": "permission",
    "p-b": "working",
    "p-c": "permission",
    "p-d": "permission",
  };

  it("lists only blocked workspaces, longest-waiting first", () => {
    const since = {
      a: { status: "permission" as const, at: 300 },
      c: { status: "permission" as const, at: 100 },
      d: { status: "permission" as const, at: 200 },
    };
    expect(needsYouWorkspaceIds(workspaces, statuses, since)).toEqual(["c", "d", "a"]);
  });

  it("ranks a blocker with no timestamp yet as the newest, keeping input order", () => {
    const since = { d: { status: "permission" as const, at: 100 } };
    expect(needsYouWorkspaceIds(workspaces, statuses, since)).toEqual(["d", "a", "c"]);
  });

  it("ranks other machines' blockers in the same queue", () => {
    const since = {
      a: { status: "permission" as const, at: 300 },
      "m1/r": { status: "permission" as const, at: 150 },
      c: { status: "permission" as const, at: 100 },
      d: { status: "permission" as const, at: 200 },
    };
    expect(needsYouWorkspaceIds(workspaces, statuses, since, ["m1/r"])).toEqual([
      "c",
      "m1/r",
      "d",
      "a",
    ]);
  });
});

describe("nextNeedsYouTarget", () => {
  it("starts at the longest-waiting workspace", () => {
    expect(nextNeedsYouTarget(["x", "y"], "elsewhere")).toBe("x");
    expect(nextNeedsYouTarget(["x", "y"], null)).toBe("x");
  });

  it("walks on from the blocked workspace the user is on, wrapping", () => {
    expect(nextNeedsYouTarget(["x", "y", "z"], "x")).toBe("y");
    expect(nextNeedsYouTarget(["x", "y", "z"], "z")).toBe("x");
  });

  it("has nowhere to go when nothing is blocked or the user is on the only one", () => {
    expect(nextNeedsYouTarget([], "x")).toBeNull();
    expect(nextNeedsYouTarget(["x"], "x")).toBeNull();
  });
});

describe("jumpToNextNeedsYou", () => {
  afterEach(() => {
    activate.mockClear();
    __resetSidebarInboxStoreForTests();
    __resetSidebarViewStoreForTests();
    useEnvironmentsStore.setState({ environments: {} });
    useAppStore.setState({ appState: null });
    useSidebarDensityStore.setState({ statusSince: {} });
  });

  function setUp({ localBlocker }: { localBlocker: boolean }) {
    vi.mocked(dbSetUiState).mockResolvedValue(undefined);
    useSidebarInboxStore.setState({ remoteJumpAvailable: true });
    useAppStore.setState({
      appState: {
        active_workspace_id: "a",
        workspaces: [ws("a"), ws("b")],
        pane_statuses: { "p-a": "working", "p-b": localBlocker ? "permission" : "working" },
      } as unknown as AppStateSnapshot,
    });
    useEnvironmentsStore.setState({
      environments: {
        m1: {
          device: { id: "m1", deviceId: "m1", nodeId: "n1", name: "Laptop", platform: "linux", lastSeenAt: null },
          status: "connected",
          pendingBrowserLabel: null,
          appState: {
            workspaces: [{ ...ws("r"), cwd: "/home/dev/app" }],
            pane_statuses: { "p-r": "permission" },
          } as unknown as AppStateSnapshot,
          error: null,
        } satisfies EnvironmentView,
      },
    });
  }

  it("requests another machine's blocker, then walks on to a local one", () => {
    setUp({ localBlocker: true });
    expect(jumpToNextNeedsYou()).toBe(true);
    expect(useSidebarInboxStore.getState().remoteJumpId).toBe("m1/r");
    expect(activate).not.toHaveBeenCalled();
    expect(jumpToNextNeedsYou()).toBe(true);
    expect(activate).toHaveBeenCalledWith("b");
    expect(useSidebarInboxStore.getState().remoteJumpId).toBeNull();
  });

  it("can reveal a lone remote blocker again after leaving Activity", () => {
    setUp({ localBlocker: false });
    expect(jumpToNextNeedsYou()).toBe(true);
    useSidebarInboxStore.getState().setRemoteJumpId(null);
    useSidebarViewStore.getState().setView("projects");

    expect(canJumpToNextNeedsYou()).toBe(true);
    expect(jumpToNextNeedsYou()).toBe(true);
    expect(useSidebarViewStore.getState().view).toBe("activity");
    expect(useSidebarInboxStore.getState().remoteJumpId).toBe("m1/r");
    expect(activate).not.toHaveBeenCalled();
  });

  it("only offers local targets when Settings replaces the sidebar", () => {
    setUp({ localBlocker: false });
    useSidebarInboxStore.setState({ remoteJumpAvailable: false });
    expect(canJumpToNextNeedsYou()).toBe(false);
    expect(jumpToNextNeedsYou()).toBe(false);
    expect(useSidebarInboxStore.getState().remoteJumpId).toBeNull();

    useAppStore.setState((state) => ({
      appState: { ...state.appState!, pane_statuses: { "p-a": "working", "p-b": "permission" } },
    }));
    expect(canJumpToNextNeedsYou()).toBe(true);
    expect(jumpToNextNeedsYou()).toBe(true);
    expect(activate).toHaveBeenCalledWith("b");
  });

  it("ranks a remote workspace from when it blocks again with Activity hidden", () => {
    setUp({ localBlocker: false });
    useSidebarViewStore.getState().setView("projects");
    const now = vi.spyOn(Date, "now").mockReturnValue(100);
    const stop = trackRemoteNeedsYou();
    try {
      const { m1 } = useEnvironmentsStore.getState().environments;
      const update = (firstStatus: PaneStatus) => useEnvironmentsStore.setState({
        environments: {
          m1: {
            ...m1,
            appState: {
              ...m1.appState!,
              workspaces: [...m1.appState!.workspaces, { ...ws("s"), cwd: "/home/dev/app" }],
              pane_statuses: { "p-r": firstStatus, "p-s": "permission" },
            },
          },
        },
      });
      now.mockReturnValue(200);
      update("working");
      now.mockReturnValue(300);
      update("permission");

      const { statusSince } = useSidebarDensityStore.getState();
      expect(needsYouWorkspaceIds([], {}, statusSince, ["m1/r", "m1/s"])).toEqual(["m1/s", "m1/r"]);
      expect(statusSince["m1/r"]?.at).toBe(300);
    } finally {
      stop();
      now.mockRestore();
    }
  });

  it("preserves a remote blocker's place across a reconnect", () => {
    setUp({ localBlocker: false });
    const now = vi.spyOn(Date, "now").mockReturnValue(100);
    const stop = trackRemoteNeedsYou();
    try {
      const { update, environments: { m1 } } = useEnvironmentsStore.getState();
      const snapshot = m1.appState!;
      const queue = () => needsYouWorkspaceIds(
        [],
        {},
        useSidebarDensityStore.getState().statusSince,
        remoteNeedsYouWorkspaceIds(remoteWorkspaces(Object.values(useEnvironmentsStore.getState().environments))),
      );
      update("m1", { status: "reconnecting" });
      now.mockReturnValue(200);
      useEnvironmentsStore.setState((state) => ({
        environments: {
          ...state.environments,
          m2: {
            ...m1,
            device: { ...m1.device, id: "m2", deviceId: "m2", name: "Desktop" },
            appState: { ...snapshot, workspaces: snapshot.workspaces.map((workspace) => ({ ...workspace })) },
          },
        },
      }));
      expect(queue()).toEqual(["m2/r"]);

      now.mockReturnValue(300);
      update("m1", { status: "connected" });
      expect(queue()).toEqual(["m1/r", "m2/r"]);
      expect(useSidebarDensityStore.getState().statusSince["m1/r"]?.at).toBe(100);

      update("m1", { appState: { ...snapshot, workspaces: [] } });
      expect(queue()).toEqual(["m2/r"]);
      expect(useSidebarDensityStore.getState().statusSince["m1/r"]).toBeUndefined();
    } finally {
      stop();
      now.mockRestore();
    }
  });
});
