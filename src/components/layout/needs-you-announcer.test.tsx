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
  it("stays quiet about workspaces already blocked at load, but stamps when they started waiting", () => {
    useSidebarDensityStore.setState({ statusSince: {}, settledAt: {}, lastSeenAt: {} });
    setStatuses({ pa: "permission" });
    render(<NeedsYouAnnouncer />);
    expect(screen.getByRole("status")).toHaveTextContent("");
    const mark = useSidebarDensityStore.getState().statusSince["ws-a"];
    expect(mark?.status).toBe("permission");
    expect(typeof mark?.at).toBe("number");
  });

  it("announces a workspace once when its agent becomes blocked", () => {
    setStatuses({ pa: "working" });
    render(<NeedsYouAnnouncer />);

    setStatuses({ pa: "permission" });
    expect(screen.getByRole("status")).toHaveTextContent("Auth fix needs you");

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

  it("keeps a row's existing blocker stamp, but re-queues a hidden workspace that blocks again", () => {
    const firstBlockedAt = Date.now() - 20 * 60_000;
    useSidebarDensityStore.setState({
      statusSince: { "ws-a": { status: "permission", at: firstBlockedAt } },
      settledAt: {},
      lastSeenAt: {},
    });
    setStatuses({ pa: "permission" });
    render(<NeedsYouAnnouncer />);
    expect(useSidebarDensityStore.getState().statusSince["ws-a"]?.at).toBe(firstBlockedAt);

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
