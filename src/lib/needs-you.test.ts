import { afterEach, describe, expect, it, vi } from "vitest";
import { useEnvironmentsStore, type EnvironmentView } from "@/environments/store";
import { useAppStore } from "@/stores/app-store";
import type { AppStateSnapshot, PaneStatus, WorkspaceSnapshot } from "@/tauri/types";
import {
  canJumpToNextNeedsYou,
  jumpToNextNeedsYou,
  needsYouWorkspaceIds,
  nextNeedsYouTarget,
} from "./needs-you";

const activate = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@/lib/perf/instrumented-activate", () => ({
  activateWorkspaceInteraction: activate,
}));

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
    document.body.innerHTML = "";
    activate.mockClear();
    useEnvironmentsStore.setState({ environments: {} });
    useAppStore.setState({ appState: null });
  });

  function setUp({ remoteCard }: { remoteCard: boolean }) {
    useAppStore.setState({
      appState: {
        active_workspace_id: "a",
        workspaces: [ws("a"), ws("b")],
        pane_statuses: { "p-a": "working", "p-b": "permission" },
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
    const card = document.createElement("div");
    card.setAttribute("data-inbox-card", "m1/r");
    card.scrollIntoView = vi.fn();
    if (remoteCard) document.body.append(card);
    return card;
  }

  it("scrolls to another machine's blocker, then walks on to a local one", () => {
    const card = setUp({ remoteCard: true });
    expect(jumpToNextNeedsYou()).toBe(true);
    expect(card.scrollIntoView).toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(jumpToNextNeedsYou()).toBe(true);
    expect(activate).toHaveBeenCalledWith("b");
  });

  it("skips another machine's blocker whose card the sidebar is not showing", () => {
    setUp({ remoteCard: false });
    expect(canJumpToNextNeedsYou()).toBe(true);
    expect(jumpToNextNeedsYou()).toBe(true);
    expect(activate).toHaveBeenCalledWith("b");
  });
});
