/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useAppStore } from "@/stores/app-store";
import { useSidebarDensityStore } from "@/stores/sidebar-density-store";
import type { AppStateSnapshot, PaneStatus } from "@/tauri/types";
import { NeedsYouAnnouncer } from "./needs-you-announcer";

function setStatuses(statuses: Record<string, PaneStatus>) {
  const workspaces = [
    { workspace_id: "ws-a", title: "Auth fix", surfaces: [{ root: { kind: "pane", pane_id: "pa" } }] },
    { workspace_id: "ws-b", title: "Docs", surfaces: [{ root: { kind: "pane", pane_id: "pb" } }] },
  ];
  act(() => {
    useAppStore.setState({
      appState: { workspaces, pane_statuses: statuses } as unknown as AppStateSnapshot,
    });
  });
}

afterEach(() => {
  cleanup();
  useAppStore.setState({ appState: null });
});

describe("NeedsYouAnnouncer", () => {
  it("stays quiet about workspaces already blocked when the app loads", () => {
    setStatuses({ pa: "permission" });
    render(<NeedsYouAnnouncer />);
    expect(screen.getByRole("status")).toHaveTextContent("");
  });

  it("announces a workspace once when its agent becomes blocked", () => {
    setStatuses({ pa: "working" });
    render(<NeedsYouAnnouncer />);

    setStatuses({ pa: "permission" });
    expect(screen.getByRole("status")).toHaveTextContent("Auth fix needs you");

    // Still blocked on the next snapshot: nothing new to say.
    const before = screen.getByRole("status").firstElementChild;
    setStatuses({ pa: "permission", pb: "working" });
    expect(screen.getByRole("status").firstElementChild).toBe(before);
  });

  it("announces again when the same workspace blocks a second time", () => {
    setStatuses({});
    render(<NeedsYouAnnouncer />);
    setStatuses({ pb: "permission" });
    const first = screen.getByRole("status").firstElementChild;

    setStatuses({ pb: "working" });
    setStatuses({ pb: "permission" });
    const second = screen.getByRole("status").firstElementChild;
    expect(second).toHaveTextContent("Docs needs you");
    expect(second).not.toBe(first);
  });

  it("stamps when a blocked workspace started waiting, without a mounted row", () => {
    // A blocker in a folded project never mounts a row, so its per-row
    // `observeStatus` never runs; the jump-to-needs-you order relies on this.
    useSidebarDensityStore.setState({ statusSince: {}, settledAt: {}, lastSeenAt: {} });
    setStatuses({ pa: "permission" });
    render(<NeedsYouAnnouncer />);
    const mark = useSidebarDensityStore.getState().statusSince["ws-a"];
    expect(mark?.status).toBe("permission");
    expect(typeof mark?.at).toBe("number");
  });

  it("does not reset a blocker's stamp that a row already made", () => {
    const stampedAt = Date.now() - 20 * 60_000;
    useSidebarDensityStore.setState({
      statusSince: { "ws-a": { status: "permission", at: stampedAt } },
      settledAt: {},
      lastSeenAt: {},
    });
    setStatuses({ pa: "permission" });
    render(<NeedsYouAnnouncer />);
    expect(useSidebarDensityStore.getState().statusSince["ws-a"]?.at).toBe(stampedAt);
  });

  it("gives a hidden workspace that blocks again a new place in the queue", () => {
    const firstBlockedAt = Date.now() - 20 * 60_000;
    useSidebarDensityStore.setState({
      statusSince: { "ws-a": { status: "permission", at: firstBlockedAt } },
      settledAt: {},
      lastSeenAt: {},
    });
    setStatuses({ pa: "permission" });
    render(<NeedsYouAnnouncer />);

    // It unblocks with no row mounted to record that, then blocks again.
    setStatuses({ pa: "working" });
    expect(useSidebarDensityStore.getState().statusSince["ws-a"]?.status).toBe("working");
    setStatuses({ pa: "permission" });

    const mark = useSidebarDensityStore.getState().statusSince["ws-a"];
    expect(mark?.status).toBe("permission");
    expect(mark!.at).toBeGreaterThan(firstBlockedAt);
  });

  it("leaves a newer status that a mounted row recorded alone", () => {
    const reviewedAt = Date.now() - 5 * 60_000;
    useSidebarDensityStore.setState({
      statusSince: { "ws-a": { status: "review", at: reviewedAt } },
      settledAt: {},
      lastSeenAt: {},
    });
    setStatuses({ pa: "review" });
    render(<NeedsYouAnnouncer />);
    expect(useSidebarDensityStore.getState().statusSince["ws-a"]).toEqual({
      status: "review",
      at: reviewedAt,
    });
  });
});
