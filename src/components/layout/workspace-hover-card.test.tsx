/// <reference types="@testing-library/jest-dom/vitest" />
import { StrictMode } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  cleanup,
  act,
  fireEvent,
} from "@testing-library/react";
import { useSidebarDensityStore } from "@/stores/sidebar-density-store";
import type {
  AppStateSnapshot,
  PortInfoSnapshot,
  WorkspaceSnapshot,
} from "@/tauri/types";
import type { HostView } from "@/tauri/commands";

let detectedPorts: PortInfoSnapshot[] = [];
let hosts: HostView[] = [];
let homeDir: string | null = "/home/u";

vi.mock("@/stores/app-store", () => {
  const state = () =>
    ({
      appState: { detected_ports: detectedPorts } as unknown as AppStateSnapshot,
    }) as unknown;
  return {
    useAppStore: Object.assign(
      vi.fn((selector: (s: unknown) => unknown) => selector(state())),
      { getState: state },
    ),
    useHomeDir: () => homeDir,
  };
});

vi.mock("@/stores/hosts-store", () => ({
  useHosts: () => hosts,
}));

vi.mock("./use-project-appearance", () => ({
  useProjectAppearance: () => ({
    customColor: null,
    imageUrl: null,
    imageVersion: 0,
  }),
}));

import {
  WorkspaceHoverCard,
  WorkspaceHoverCardBody,
} from "./workspace-hover-card";
import { WorkspaceMenuOpenContext } from "./workspace-menu-open-context";
import { __resetHoverCardGroupForTests } from "@/lib/hover-card-group";

function makeWorkspace(
  overrides: Partial<WorkspaceSnapshot> = {},
): WorkspaceSnapshot {
  return {
    workspace_id: "ws-1",
    title: "my-workspace",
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
    tabs: [],
    active_tab_id: "",
    active_surface_id: "",
    surfaces: [],
    ...overrides,
  };
}

function makePort(overrides: Partial<PortInfoSnapshot> = {}): PortInfoSnapshot {
  return {
    port: 3000,
    pid: 1,
    process_name: "node",
    workspace_id: "ws-1",
    label: null,
    source: null,
    ...overrides,
  };
}

function renderBody(
  workspace: WorkspaceSnapshot,
  status: Parameters<typeof WorkspaceHoverCardBody>[0]["status"] = null,
) {
  return render(
    <WorkspaceHoverCardBody
      workspace={workspace}
      repo={{ name: "myapp", path: "/home/u/projects/myapp" }}
      status={status}
    />,
  );
}

function valueFor(label: string): string {
  const labelEl = screen.getByText(label);
  return labelEl.nextElementSibling?.textContent ?? "";
}

beforeEach(() => {
  detectedPorts = [];
  hosts = [];
  homeDir = "/home/u";
});

afterEach(cleanup);

describe("WorkspaceHoverCardBody — header", () => {
  it("shows the repo name and the FULL title (the row truncates it)", () => {
    renderBody(
      makeWorkspace({
        title: "a-very-long-workspace-name-the-sidebar-row-cannot-show",
      }),
    );
    expect(screen.getByText("myapp")).toBeInTheDocument();
    expect(
      screen.getByText("a-very-long-workspace-name-the-sidebar-row-cannot-show"),
    ).toBeInTheDocument();
  });

  it("renders the linked issue number and title under the workspace title", () => {
    renderBody(
      makeWorkspace({
        linked_issue: {
          number: 42,
          title: "Fix the flaky sidebar test",
          state: "Open",
          labels: [],
        },
      }),
    );
    expect(screen.getByText("#42")).toBeInTheDocument();
    expect(screen.getByText(/Fix the flaky sidebar test/)).toBeInTheDocument();
  });

  it("labels each agent status with its symbol, word and tone, and idle when there is none", () => {
    const toneOf = (word: string) => screen.getByText(word).closest("[data-status-kind]");
    const { unmount } = renderBody(makeWorkspace(), "working");
    expect(toneOf("Working")).toHaveClass("text-foreground");
    expect(toneOf("Working")?.querySelector('[data-slot="status-symbol"]')).not.toBeNull();
    unmount();

    const needs = renderBody(makeWorkspace(), "permission");
    expect(toneOf("Needs you")).toHaveClass("text-needs-you");
    needs.unmount();

    const review = renderBody(makeWorkspace(), "review");
    expect(toneOf("Done")).toHaveClass("text-ok");
    review.unmount();

    renderBody(makeWorkspace(), null);
    expect(toneOf("Idle")).toHaveClass("text-subtle-foreground");
  });

  it("ticks the elapsed label on the coarse clock while the card stays open", () => {
    vi.useFakeTimers();
    try {
      useSidebarDensityStore.setState({
        statusSince: {
          "ws-1": { status: "working", at: Date.now() - 60_000 },
        },
      });
      renderBody(makeWorkspace(), "working");
      expect(screen.getByText("1m")).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(4 * 60_000);
      });
      expect(screen.getByText("5m")).toBeInTheDocument();
    } finally {
      useSidebarDensityStore.setState({ statusSince: {} });
      vi.useRealTimers();
    }
  });
});

describe("WorkspaceHoverCardBody — git rows", () => {
  it("surfaces behind + changed-file counts the sidebar row never shows", () => {
    renderBody(
      makeWorkspace({
        git_branch: "feature/x",
        git_ahead: 2,
        git_behind: 3,
        git_additions: 10,
        git_deletions: 4,
        git_changed_files: 6,
      }),
    );
    expect(valueFor("Branch")).toBe("feature/x");
    expect(valueFor("Uncommitted")).toBe("+10 −4");
    expect(valueFor("Changed files")).toBe("6");
    expect(valueFor("Ahead")).toBe("↑2");
    expect(valueFor("Behind")).toBe("↓3");
  });

  it("states a clean working tree outright and omits rows with nothing to report", () => {
    renderBody(makeWorkspace({ git_branch: "main" }));
    expect(valueFor("Working tree")).toBe("clean");
    for (const label of [
      "Uncommitted",
      "Changed files",
      "Ahead",
      "Behind",
      "Port",
      "Ports",
      "Process",
      "Processes",
    ]) {
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    }
  });

  it("drops every git row for a non-git workspace", () => {
    renderBody(
      makeWorkspace({
        is_git: false,
        git_branch: "main",
        git_additions: 5,
        git_changed_files: 2,
      }),
    );
    for (const label of [
      "Branch",
      "Uncommitted",
      "Changed files",
      "Working tree",
    ]) {
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    }
  });
});

describe("WorkspaceHoverCardBody — PR, issue, ports", () => {
  it("lists every PR of a set, bottom of the stack first, each with its state", () => {
    const states = ["MERGED", "MERGED", "MERGED", "MERGED", "OPEN", "OPEN", "OPEN", "OPEN", "OPEN"];
    const stack = states.map((state, i) => ({
      number: 372 + i,
      state,
      url: `https://github.com/u/r/pull/${372 + i}`,
      head_branch: `ui-pass/0${i + 1}`,
      base_branch: i === 0 ? "main" : `ui-pass/0${i}`,
      source: "worktree" as const,
    }));
    const primaryFirst = [stack[4], ...stack.slice(0, 4), ...stack.slice(5)];
    const { container } = renderBody(
      makeWorkspace({
        git_branch: "goal-passpage-space-task",
        pr_number: 376,
        pr_state: "OPEN",
        prs: primaryFirst,
      }),
    );

    expect(valueFor("Stack of 9")).toBe("5 open, 4 merged");
    const rows = [...container.querySelectorAll("[data-pr-set-row]")];
    expect(rows.map((r) => r.getAttribute("data-pr-set-row"))).toEqual(
      ["372", "373", "374", "375", "376", "377", "378", "379", "380"],
    );
    expect(container.querySelectorAll("[data-pr-stack-rail]")).toHaveLength(16);
    expect(screen.getByRole("button", { name: "#372 · merged · ui-pass/01" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "#380 · open · ui-pass/09" })).toBeInTheDocument();
    expect(screen.getByText("#372")).toHaveClass("text-accent-violet");
    expect(screen.getByText("#380")).toHaveClass("text-status-open");
    expect(screen.queryByText("Pull request")).not.toBeInTheDocument();
  });

  it("ends a stack's rail at the last row shown when the list is capped", () => {
    const stack = Array.from({ length: 12 }, (_, i) => ({
      number: 100 + i,
      state: "OPEN",
      url: `https://github.com/u/r/pull/${100 + i}`,
      head_branch: `layer-${i + 1}`,
      base_branch: i === 0 ? "main" : `layer-${i}`,
      source: "worktree" as const,
    }));
    const { container } = renderBody(makeWorkspace({ prs: stack }));

    expect(container.querySelectorAll("[data-pr-set-row]")).toHaveLength(10);
    expect(screen.getByText("+2 more")).toBeInTheDocument();
    expect(container.querySelectorAll("[data-pr-stack-rail]")).toHaveLength(18);
  });

  it("shows PR number and state with the shared PR tone", () => {
    renderBody(makeWorkspace({ pr_number: 140, pr_state: "merged" }));
    expect(valueFor("Pull request")).toBe("#140 · merged");
    expect(screen.getByText("#140 · merged")).toHaveClass("text-accent-violet");
  });

  it("names the PR's own branch only when it is not the checked-out one", () => {
    const { unmount } = renderBody(
      makeWorkspace({
        git_branch: "fix-ui-borders",
        pr_number: 250,
        pr_state: "open",
        pr_head_branch: "appimage-child-env-hygiene",
      }),
    );
    expect(valueFor("PR branch")).toBe("appimage-child-env-hygiene");
    unmount();

    renderBody(
      makeWorkspace({
        git_branch: "fix-ui-borders",
        pr_number: 251,
        pr_state: "open",
        pr_head_branch: "fix-ui-borders",
      }),
    );
    expect(screen.queryByText("PR branch")).not.toBeInTheDocument();
  });

  it("omits the PR branch row for a pre-field snapshot", () => {
    renderBody(
      makeWorkspace({ git_branch: "main", pr_number: 9, pr_state: "open" }),
    );
    expect(screen.queryByText("PR branch")).not.toBeInTheDocument();
  });

  it("tones an open issue as success and a closed one as muted", () => {
    const { unmount } = renderBody(
      makeWorkspace({
        linked_issue: { number: 7, title: "t", state: "Open", labels: [] },
      }),
    );
    expect(screen.getByText("#7 · Open")).toHaveClass("text-ok");
    unmount();

    renderBody(
      makeWorkspace({
        linked_issue: { number: 7, title: "t", state: "Closed", labels: [] },
      }),
    );
    expect(screen.getByText("#7 · Closed")).toHaveClass("text-muted-foreground");
  });

  it("lists this workspace's ports only, singular label for one", () => {
    detectedPorts = [
      makePort({ port: 3000 }),
      makePort({ port: 5173, workspace_id: "other-ws" }),
    ];
    renderBody(makeWorkspace());
    expect(valueFor("Port")).toBe(":3000");
  });

  it("caps the port list at three and counts the overflow", () => {
    detectedPorts = [3000, 3001, 3002, 3003, 3004].map((port) =>
      makePort({ port }),
    );
    renderBody(makeWorkspace());
    expect(valueFor("Ports")).toBe(":3000 :3001 :3002 +2");
  });

  it("shows the matching running-process indicator as the final detail row", () => {
    detectedPorts = [
      makePort({ port: 3000, pid: 10 }),
      makePort({ port: 3001, pid: 10 }),
      makePort({ port: 5173, pid: 20 }),
    ];
    const { container } = renderBody(makeWorkspace());

    expect(valueFor("Processes")).toBe("2 running");
    expect(screen.getByLabelText("2 running processes")).toBeInTheDocument();
    expect(container.querySelector(".lucide-terminal")).toBeInTheDocument();

    const detailRows = container.querySelectorAll(".flex.flex-col > div");
    expect(detailRows.item(detailRows.length - 1)).toHaveTextContent(
      "Processes2 running",
    );
  });

  it("uses the singular label for a lone process", () => {
    detectedPorts = [makePort({ port: 3000, pid: 10 })];
    renderBody(makeWorkspace());

    expect(valueFor("Process")).toBe("1 running");
    expect(screen.getByLabelText("1 running process")).toBeInTheDocument();
    expect(screen.queryByText("Processes")).not.toBeInTheDocument();
  });

  it("counts each Docker-published port, which all share the pid-0 sentinel", () => {
    detectedPorts = [
      makePort({ port: 3000, pid: 0, source: "docker", label: "app-web-1" }),
      makePort({ port: 5432, pid: 0, source: "docker", label: "app-db-1" }),
      makePort({ port: 6379, pid: 0, source: "docker", label: "app-cache-1" }),
    ];
    renderBody(makeWorkspace());

    expect(valueFor("Processes")).toBe("3 running");
  });

  it("makes no running claim for statically configured ports", () => {
    detectedPorts = [
      makePort({ port: 3000, pid: 0, source: null, process_name: "" }),
      makePort({ port: 8080, pid: 0, source: null, process_name: "" }),
    ];
    renderBody(makeWorkspace());

    expect(valueFor("Ports")).toBe(":3000 :8080");
    expect(screen.queryByText("Process")).not.toBeInTheDocument();
    expect(screen.queryByText("Processes")).not.toBeInTheDocument();
  });

});

describe("WorkspaceHoverCardBody — location, mute, path", () => {
  it("reads 'This device' for a local workspace", () => {
    renderBody(makeWorkspace());
    expect(valueFor("Location")).toBe("This device");
  });

  it.each([
    ["a remote workspace", { host_id: 3 }],
    ["a thread that runs there in place", { host_id: 3, attach_only: true }],
  ])("names the host for %s", (_label, overrides) => {
    hosts = [{ id: 3, name: "beelink" } as HostView];
    renderBody(makeWorkspace(overrides));
    expect(valueFor("Location")).toBe("beelink");
    expect(screen.getByText("beelink")).toHaveClass("text-status-remote");
  });

  it("still reads as remote when the hosts list has not resolved the name yet", () => {
    hosts = [];
    renderBody(makeWorkspace({ host_id: 9 }));
    expect(valueFor("Location")).toBe("Another device");
    expect(screen.getByText("Another device")).toHaveClass("text-status-remote");
  });

  it("shows the muted row only when notifications are muted", () => {
    const { unmount } = renderBody(makeWorkspace({ notifications_muted: true }));
    expect(valueFor("Notifications")).toBe("muted");
    unmount();

    renderBody(makeWorkspace({ notifications_muted: false }));
    expect(screen.queryByText("Notifications")).not.toBeInTheDocument();
  });

  it.each([
    [
      "prefers the worktree path and collapses $HOME to ~",
      "/home/u",
      { worktree_path: "/home/u/.codemux/worktrees/myapp/feat-x" },
      "~/.codemux/worktrees/myapp/feat-x",
    ],
    [
      "keeps a sibling-prefix path absolute (home /home/u vs /home/u2)",
      "/home/u",
      { cwd: "/home/u2/project" },
      "/home/u2/project",
    ],
    ["collapses a path that IS the home dir to a bare ~", "/home/u", { cwd: "/home/u" }, "~"],
    [
      "shortens under a home dir reported with a trailing separator",
      "/home/u/",
      { cwd: "/home/u/projects/myapp" },
      "~/projects/myapp",
    ],
  ])("%s", (_label, home, overrides, shown) => {
    homeDir = home;
    renderBody(makeWorkspace(overrides));
    expect(screen.getByText(shown)).toBeInTheDocument();
  });

  it("falls back to the remote cwd for an attach-in-place workspace", () => {
    hosts = [{ id: 1, name: "box" } as HostView];
    renderBody(
      makeWorkspace({
        host_id: 1,
        attach_only: true,
        worktree_path: null,
        remote_cwd: "/srv/work/myapp",
      }),
    );
    expect(screen.getByText("/srv/work/myapp")).toBeInTheDocument();
  });
});

describe("WorkspaceHoverCard — hover timing", () => {
  const OPEN_DELAY_MS = 400;
  const CLOSE_DELAY_MS = 100;
  const GROUP_TIMEOUT_MS = 400;

  beforeEach(() => {
    vi.useFakeTimers();
    __resetHoverCardGroupForTests();
  });

  afterEach(() => {
    __resetHoverCardGroupForTests();
    vi.useRealTimers();
  });

  function renderRows({ strict = false }: { strict?: boolean } = {}) {
    const rows = (
      <>
        {["alpha", "beta"].map((title) => (
          <WorkspaceHoverCard
            key={title}
            workspace={makeWorkspace({ workspace_id: title, title })}
            repo={{ name: "myapp", path: "/home/u/projects/myapp" }}
            status={null}
          >
            <button type="button">{`row-${title}`}</button>
          </WorkspaceHoverCard>
        ))}
      </>
    );
    render(strict ? <StrictMode>{rows}</StrictMode> : rows);
    return {
      alpha: screen.getByText("row-alpha"),
      beta: screen.getByText("row-beta"),
    };
  }

  // React synthesises onPointerEnter/Leave from pointerover/pointerout, so
  // firing the enter/leave events directly would never reach Radix.
  function pointerEnter(el: HTMLElement) {
    act(() => {
      fireEvent.pointerOver(el, { pointerType: "mouse", relatedTarget: null });
    });
  }
  function pointerLeave(el: HTMLElement) {
    act(() => {
      fireEvent.pointerOut(el, {
        pointerType: "mouse",
        relatedTarget: document.body,
      });
    });
  }
  function advance(ms: number) {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  }

  function card(): HTMLElement | null {
    return document.querySelector("[data-slot='hover-card-content']");
  }

  it("holds the first card back by the open delay, so a sweep past a row never flashes it", () => {
    const { alpha } = renderRows();
    pointerEnter(alpha);

    advance(OPEN_DELAY_MS - 1);
    expect(card()).toBeNull();

    advance(1);
    expect(card()).not.toBeNull();
    expect(screen.getByText("alpha")).toBeInTheDocument();
  });

  it("suppresses a pending hover after pointer-down until the pointer leaves", () => {
    const { alpha } = renderRows({ strict: true });
    pointerEnter(alpha);
    advance(50);
    fireEvent.pointerDown(alpha, { pointerType: "mouse" });
    fireEvent.focus(alpha);
    fireEvent.click(alpha);
    advance(1000);
    expect(card()).toBeNull();

    pointerLeave(alpha);
    pointerEnter(alpha);
    advance(OPEN_DELAY_MS);
    expect(screen.getByText("alpha")).toBeInTheDocument();
  });

  it("dismisses an already-open card on pointer-down", () => {
    const { alpha } = renderRows();
    pointerEnter(alpha);
    advance(OPEN_DELAY_MS);
    expect(card()).not.toBeNull();

    fireEvent.pointerDown(alpha, { pointerType: "mouse" });
    fireEvent.focus(alpha);
    advance(1000);
    expect(card()).toBeNull();
  });

  it("suppresses a clicked row even during the instant group phase", () => {
    const { alpha, beta } = renderRows();
    pointerEnter(alpha);
    advance(OPEN_DELAY_MS);
    pointerLeave(alpha);
    pointerEnter(beta);
    fireEvent.pointerDown(beta, { pointerType: "mouse" });
    advance(1000);
    expect(screen.queryByText("beta")).not.toBeInTheDocument();

    pointerLeave(beta);
    pointerEnter(beta);
    advance(OPEN_DELAY_MS);
    expect(screen.getByText("beta")).toBeInTheDocument();
  });

  it("captures pointer-down on nested actions that stop propagation", () => {
    render(
      <WorkspaceHoverCard
        workspace={makeWorkspace()}
        repo={{ name: "myapp", path: "/home/u/projects/myapp" }}
        status={null}
      >
        <div data-testid="nested-row">
          <button onPointerDown={(e) => e.stopPropagation()}>Action</button>
        </div>
      </WorkspaceHoverCard>,
    );
    const row = screen.getByTestId("nested-row");
    pointerEnter(row);
    advance(50);
    fireEvent.pointerDown(screen.getByText("Action"));
    advance(1000);
    expect(card()).toBeNull();
  });

  it("opens the NEXT row's card with no delay at all once a card is already up", () => {
    const { alpha, beta } = renderRows();
    pointerEnter(alpha);
    advance(OPEN_DELAY_MS);
    expect(screen.getByText("alpha")).toBeInTheDocument();

    pointerLeave(alpha);
    pointerEnter(beta);
    advance(0);
    expect(screen.getByText("beta")).toBeInTheDocument();
  });

  it("retires the previous card the instant the next one opens, instead of holding it for its close delay", () => {
    const { alpha, beta } = renderRows();
    pointerEnter(alpha);
    advance(OPEN_DELAY_MS);

    pointerLeave(alpha);
    pointerEnter(beta);
    advance(0);

    expect(screen.queryByText("alpha")).not.toBeInTheDocument();
    expect(document.querySelectorAll("[data-slot='hover-card-content']")).toHaveLength(1);
  });

  it("keeps the close delay for the pointer travelling into the card itself", () => {
    const { alpha } = renderRows();
    pointerEnter(alpha);
    advance(OPEN_DELAY_MS);

    pointerLeave(alpha);
    advance(CLOSE_DELAY_MS - 1);
    expect(screen.getByText("alpha")).toBeInTheDocument();

    advance(1);
    expect(screen.queryByText("alpha")).not.toBeInTheDocument();
  });

  it("marks only the cards that skipped the delay as instant, so a deliberate hover still animates in", () => {
    const { alpha, beta } = renderRows();
    pointerEnter(alpha);
    advance(OPEN_DELAY_MS);
    expect(card()).not.toHaveAttribute("data-instant");

    pointerLeave(alpha);
    pointerEnter(beta);
    advance(0);
    expect(card()).toHaveAttribute("data-instant");
  });

  it("marks instant the same way under StrictMode, where state updaters run twice", () => {
    const { alpha, beta } = renderRows({ strict: true });
    pointerEnter(alpha);
    advance(OPEN_DELAY_MS);
    expect(card()).not.toHaveAttribute("data-instant");

    pointerLeave(alpha);
    pointerEnter(beta);
    advance(0);
    expect(card()).toHaveAttribute("data-instant");
  });

  it("goes back to the full delay once the group phase has lapsed", () => {
    const { alpha, beta } = renderRows();
    pointerEnter(alpha);
    advance(OPEN_DELAY_MS);
    pointerLeave(alpha);
    advance(CLOSE_DELAY_MS);
    advance(GROUP_TIMEOUT_MS);

    pointerEnter(beta);
    advance(OPEN_DELAY_MS - 1);
    expect(card()).toBeNull();
    advance(1);
    expect(screen.getByText("beta")).toBeInTheDocument();
  });

  function renderMenuRow() {
    const row = (menuOpen: boolean) => (
      <WorkspaceMenuOpenContext.Provider value={menuOpen}>
        <WorkspaceHoverCard
          workspace={makeWorkspace({ workspace_id: "alpha", title: "alpha" })}
          repo={{ name: "myapp", path: "/home/u/projects/myapp" }}
          status={null}
        >
          <div tabIndex={0}>row-alpha</div>
        </WorkspaceHoverCard>
      </WorkspaceMenuOpenContext.Provider>
    );
    const view = render(row(false));
    return {
      alpha: screen.getByText("row-alpha"),
      setMenuOpen: (open: boolean) => view.rerender(row(open)),
    };
  }

  it("does not measure a row to dismiss a keyboard menu with no pointer location", () => {
    const { alpha, setMenuOpen } = renderMenuRow();
    const measure = vi.spyOn(alpha, "getBoundingClientRect");
    setMenuOpen(true);
    setMenuOpen(false);
    expect(measure).not.toHaveBeenCalled();
  });

  it("never opens over the row's right-click menu, nor when focus returns after it", () => {
    const { alpha, setMenuOpen } = renderMenuRow();
    pointerEnter(alpha);
    advance(50);
    fireEvent.pointerDown(alpha, { pointerType: "mouse", button: 2 });
    setMenuOpen(true);
    pointerLeave(alpha);
    fireEvent.focus(alpha);
    advance(1000);
    expect(card()).toBeNull();

    setMenuOpen(false);
    pointerEnter(alpha);
    fireEvent.focus(alpha);
    advance(1000);
    expect(card()).toBeNull();

    pointerLeave(alpha);
    pointerEnter(alpha);
    advance(OPEN_DELAY_MS);
    expect(card()).not.toBeNull();
  });

  it("opens on the next hover when the menu closes with the pointer off the row", () => {
    const { alpha, setMenuOpen } = renderMenuRow();
    vi.spyOn(alpha, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 100, 200, 30),
    );
    pointerEnter(alpha);
    fireEvent.pointerDown(alpha, {
      pointerType: "mouse",
      button: 2,
      clientX: 20,
      clientY: 110,
    });
    setMenuOpen(true);
    pointerLeave(alpha);
    act(() => {
      fireEvent.pointerMove(window, { clientX: 60, clientY: 400 });
    });
    setMenuOpen(false);

    pointerEnter(alpha);
    advance(OPEN_DELAY_MS);
    expect(card()).not.toBeNull();
  });

  it("ignores focus returning when the menu closes with the pointer off the row", () => {
    const { alpha, setMenuOpen } = renderMenuRow();
    vi.spyOn(alpha, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 100, 200, 30),
    );
    fireEvent.pointerDown(alpha, {
      pointerType: "mouse",
      button: 2,
      clientX: 20,
      clientY: 110,
    });
    setMenuOpen(true);
    pointerLeave(alpha);
    fireEvent.blur(alpha);
    act(() => {
      fireEvent.pointerMove(window, { clientX: 60, clientY: 400 });
    });
    setMenuOpen(false);

    fireEvent.focus(alpha);
    advance(1000);
    expect(card()).toBeNull();

    fireEvent.blur(alpha);
    pointerEnter(alpha);
    advance(OPEN_DELAY_MS);
    expect(card()).not.toBeNull();
  });

  it("stays suppressed when the menu closes with the pointer still on the row", () => {
    const { alpha, setMenuOpen } = renderMenuRow();
    vi.spyOn(alpha, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 100, 200, 30),
    );
    pointerEnter(alpha);
    fireEvent.pointerDown(alpha, {
      pointerType: "mouse",
      button: 2,
      clientX: 20,
      clientY: 110,
    });
    setMenuOpen(true);
    pointerLeave(alpha);
    setMenuOpen(false);

    pointerEnter(alpha);
    advance(1000);
    expect(card()).toBeNull();
  });

  it("lets focus open the card again after a keyboard-opened menu closes", () => {
    const { alpha, setMenuOpen } = renderMenuRow();
    fireEvent.focus(alpha);
    setMenuOpen(true);
    fireEvent.blur(alpha);
    setMenuOpen(false);
    fireEvent.focus(alpha);
    advance(1000);
    expect(card()).toBeNull();

    fireEvent.blur(alpha);
    fireEvent.focus(alpha);
    advance(OPEN_DELAY_MS);
    expect(card()).not.toBeNull();
  });

  it("opens on the first hover after a keyboard-opened menu closes", () => {
    const { alpha, setMenuOpen } = renderMenuRow();
    setMenuOpen(true);
    setMenuOpen(false);

    pointerEnter(alpha);
    advance(OPEN_DELAY_MS);
    expect(card()).not.toBeNull();
  });

  it("keeps a click on a nested action suppressed while focus is already in the row", () => {
    render(
      <WorkspaceHoverCard
        workspace={makeWorkspace()}
        repo={{ name: "myapp", path: "/home/u/projects/myapp" }}
        status={null}
      >
        <div tabIndex={0} data-testid="focus-row">
          <button type="button">Snooze</button>
        </div>
      </WorkspaceHoverCard>,
    );
    const row = screen.getByTestId("focus-row");
    const action = screen.getByText("Snooze");
    pointerEnter(row);
    advance(OPEN_DELAY_MS);
    expect(card()).not.toBeNull();

    fireEvent.pointerDown(row, { pointerType: "mouse" });
    act(() => row.focus());
    fireEvent.pointerDown(action, { pointerType: "mouse" });
    act(() => action.focus());
    advance(1000);
    expect(card()).toBeNull();
  });

  it("opens on the first hover after a keyboard menu on a row clicked earlier", () => {
    const { alpha, setMenuOpen } = renderMenuRow();
    vi.spyOn(alpha, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 100, 200, 30),
    );
    pointerEnter(alpha);
    fireEvent.pointerDown(alpha, {
      pointerType: "mouse",
      clientX: 20,
      clientY: 110,
    });
    pointerLeave(alpha);
    fireEvent.focus(alpha);
    setMenuOpen(true);
    setMenuOpen(false);
    fireEvent.focus(alpha);

    pointerEnter(alpha);
    advance(OPEN_DELAY_MS);
    expect(card()).not.toBeNull();
  });

  it("closes an open card when the menu opens from the keyboard", () => {
    const { alpha, setMenuOpen } = renderMenuRow();
    pointerEnter(alpha);
    advance(OPEN_DELAY_MS);
    expect(card()).not.toBeNull();

    setMenuOpen(true);
    advance(1000);
    expect(card()).toBeNull();
  });
});

describe("hosting provider", () => {
  it("uses GitLab's label and `!` sigil and names a self-hosted instance", () => {
    renderBody(
      makeWorkspace({
        pr_number: 42,
        pr_state: "OPEN",
        pr_url: "https://gitlab.acme.com/acme/app/-/merge_requests/42",
        provider_kind: "gitlab",
      }),
    );
    expect(valueFor("Merge request")).toContain("!42");
    expect(screen.queryByText("Pull request")).not.toBeInTheDocument();
    expect(valueFor("Hosting")).toBe("GitLab · gitlab.acme.com");
  });

  it("omits the product's own domain from the Hosting row", () => {
    renderBody(
      makeWorkspace({
        pr_number: 1,
        pr_state: "OPEN",
        pr_url: "https://gitlab.com/acme/app/-/merge_requests/1",
        provider_kind: "gitlab",
      }),
    );
    expect(valueFor("Hosting")).toBe("GitLab");
  });

  it("shows no Hosting row when detection never classified the checkout", () => {
    renderBody(
      makeWorkspace({
        pr_number: 7,
        pr_state: "OPEN",
        pr_url: "https://github.com/acme/app/pull/7",
      }),
    );
    expect(screen.queryByText("Hosting")).not.toBeInTheDocument();
    expect(valueFor("Pull request")).toContain("#7");
  });

  it("labels a side-branch row with the product's abbreviation", () => {
    renderBody(
      makeWorkspace({
        git_branch: "main",
        pr_number: 9,
        pr_state: "OPEN",
        pr_head_branch: "feature/x",
        pr_url: "https://gitlab.com/acme/app/-/merge_requests/9",
        provider_kind: "gitlab",
      }),
    );
    expect(screen.getByText("MR branch")).toBeInTheDocument();
  });
});
