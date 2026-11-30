/// <reference types="@testing-library/jest-dom/vitest" />
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  cleanup,
  fireEvent,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TooltipProvider } from "@/components/ui/tooltip";
import type {
  ActivePaneStatus,
  AppStateSnapshot,
  WorkspaceSnapshot,
} from "@/tauri/types";

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
}));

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
  getGithubIssue: vi.fn().mockResolvedValue(null),
  hostsList: vi.fn().mockResolvedValue([]),
  workspacePushToHost: vi.fn().mockResolvedValue({ ok: true, message: "" }),
  workspacePullBack: vi.fn().mockResolvedValue({ ok: true, message: "" }),
}));

// Per-test device list; reset in `beforeEach`.
let hosts: { id: number; name: string }[] = [];
vi.mock("@/stores/hosts-store", () => ({ useHosts: () => hosts }));

// These tests exercise the row's actions and appearance. Keep userEvent's
// incidental pointer/focus events from starting real Radix hover timers that
// can outlive teardown; hover behavior has its own workspace-hover-card tests.
vi.mock("./workspace-hover-card", () => ({
  WorkspaceHoverCard: ({ children }: { children: React.ReactNode }) => children,
}));

function appStoreState() {
  return {
    appState: {
      workspaces: [],
      pane_statuses: {},
      active_workspace_id: "",
    } as unknown as AppStateSnapshot,
    homeDir: "/home/u",
    workspacePushPullInFlight: null,
    workspacePushPullStartedAt: null,
    setWorkspacePushPullInFlight: vi.fn(),
    // Optimistic selection: the activation helper writes these before invoke.
    pendingActiveWorkspaceId: null,
    pendingActivationAt: null,
    beginPendingActivation: vi.fn(),
    clearPendingActivation: vi.fn(),
  };
}

vi.mock("@/stores/app-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/app-store")>();
  const useAppStore = Object.assign(
    vi.fn((selector: (s: unknown) => unknown) => selector(appStoreState())),
    { getState: () => appStoreState() },
  );
  // The real selectors run against the faked slice — the activation helper
  // reads `selectActiveWorkspaceId` to decide whether to open a trace.
  return { ...actual, useAppStore, useHomeDir: () => "/home/u" };
});

// Late imports so the mocks above apply.
import {
  SidebarInboxCard,
  META_CLUSTER_MIN_WIDTH,
  metaClusterWidth,
} from "./sidebar-inbox-card";
import { activateWorkspace, getGithubIssue } from "@/tauri/commands";
import { useSidebarDensityStore } from "@/stores/sidebar-density-store";

const HOUR = 3_600_000;

function makeWorkspace(
  overrides: Partial<WorkspaceSnapshot> = {},
): WorkspaceSnapshot {
  return {
    workspace_id: "ws-1",
    title: "Ship it",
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
  } as WorkspaceSnapshot;
}

type CardProps = React.ComponentProps<typeof SidebarInboxCard>;

function renderCard(overrides: Partial<CardProps> = {}) {
  const props: CardProps = {
    workspace: makeWorkspace(),
    repo: { name: "myapp", path: "/home/u/projects/myapp" },
    isActive: false,
    status: null,
    showGitStats: true,
    now: 0,
    leaving: false,
    justUnsettled: false,
    onSettle: vi.fn(),
    onSnooze: vi.fn(),
    unread: false,
    woke: false,
    selected: false,
    onSelect: vi.fn(),
    onMarkUnread: vi.fn(),
    ...overrides,
  };
  const utils = render(
    <TooltipProvider>
      <SidebarInboxCard {...props} />
    </TooltipProvider>,
  );
  // The Settle/Snooze buttons carry the workspace title in their labels too,
  // so the card itself is addressed by its data attribute rather than by role.
  const card = utils.container.querySelector(
    "[data-inbox-card]",
  ) as HTMLElement;
  return { ...utils, props, card };
}

function metaLine(container: HTMLElement) {
  return container.querySelector("[data-meta-line]") as HTMLElement;
}

beforeEach(() => {
  vi.mocked(activateWorkspace).mockClear();
  vi.mocked(getGithubIssue).mockClear();
  hosts = [];
  useSidebarDensityStore.setState({
    statusSince: {},
    settledAt: {},
    lastSeenAt: {},
    workHistory: {},
  });
});
afterEach(cleanup);

describe("SidebarInboxCard — two lines", () => {
  it.each([null, "working", "permission", "review"] as const)(
    "draws the title, then the status word and the project tag (%s)",
    (status) => {
      const { card, container } = renderCard({
        status,
        workspace: makeWorkspace({ title: "myapp" }),
      });
      // The title once, on its own line; the project is the tag on line two.
      expect(within(card).getAllByText("myapp")).toHaveLength(1);
      const line = metaLine(container);
      expect(within(line).getByRole("img", { name: "myapp" })).toHaveAttribute(
        "data-slot",
        "project-tag",
      );
      const words: Record<string, string> = {
        working: "Working",
        permission: "Needs you",
        review: "Done",
      };
      const word = words[status ?? ""] ?? "Idle";
      expect(line.firstElementChild).toHaveTextContent(word);
      if (status === "working") {
        expect(within(card).getByRole("status")).toHaveTextContent("Working");
      }
    },
  );

  it("leaves the branch to the hover card", () => {
    const { card } = renderCard({
      workspace: makeWorkspace({ title: "Ship it", git_branch: "feat/ship", git_ahead: 2 }),
    });
    expect(within(card).queryByText("feat/ship")).toBeNull();
    expect(within(card).queryByText("↑2")).toBeNull();
  });

  it("says what a blocked row is waiting on, beside its status", () => {
    const { container } = renderCard({
      status: "permission",
      workspace: makeWorkspace({ latest_agent_state: "Permission: run npm test" } as Partial<WorkspaceSnapshot>),
    });
    expect(metaLine(container)).toHaveTextContent("Needs you");
  });
});

describe("SidebarInboxCard — active card in view", () => {
  const scrollIntoView = vi.fn();
  beforeEach(() => {
    scrollIntoView.mockClear();
    Element.prototype.scrollIntoView = scrollIntoView;
  });
  afterEach(() => {
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it("jumps to the active card on first paint and glides on later activation", () => {
    const { rerender, props } = renderCard({ isActive: true });
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest", behavior: "auto" });

    const draw = (isActive: boolean, now = 0) =>
      rerender(
        <TooltipProvider>
          <SidebarInboxCard {...props} isActive={isActive} now={now} />
        </TooltipProvider>,
      );
    draw(false);
    draw(true);
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest", behavior: "smooth" });

    // A re-render that leaves the card active never scrolls again.
    draw(true, 5_000);
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it("does not scroll for an inactive card", () => {
    renderCard({ isActive: false });
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});

describe("SidebarInboxCard — lines changed", () => {
  it.each([
    [1, 0, "1 line added, 0 removed", "+1"],
    [0, 1, "0 lines added, 1 removed", "−1"],
  ] as const)("labels one-sided changes (%i added, %i removed)", (added, removed, label, text) => {
    const { card } = renderCard({
      status: "review",
      workspace: makeWorkspace({ git_additions: added, git_deletions: removed }),
    });
    const stats = within(card).getByRole("img", { name: label });
    expect(stats).toHaveAttribute("title", label);
    expect(stats).toHaveTextContent(text);
  });

  it("does not expose line counts when git stats are hidden", () => {
    const { card } = renderCard({
      status: "review",
      showGitStats: false,
      workspace: makeWorkspace({ git_additions: 11, git_deletions: 3 }),
    });
    expect(within(card).queryByRole("img", { name: /lines added/ })).toBeNull();
  });

  it("explains additions and deletions without changing their compact text", () => {
    const { card } = renderCard({
      status: "review",
      workspace: makeWorkspace({ git_additions: 11, git_deletions: 3 }),
    });
    const stats = within(card).getByRole("img", {
      name: "11 lines added, 3 removed",
    });
    expect(stats).toHaveAttribute("title", "11 lines added, 3 removed");
    expect(stats).toHaveTextContent("+11 −3");
    expect(within(stats).getByText("+11")).toHaveClass("text-ok");
    expect(within(stats).getByText("−3")).toHaveClass("text-bad");
  });

  it.each([null, "working", "permission", "monitoring"] as const)(
    "shows them on a finished row only, not while %s",
    (status) => {
      const { card } = renderCard({
        status: status as ActivePaneStatus | null,
        workspace: makeWorkspace({ git_additions: 11, git_deletions: 3 }),
      });
      expect(within(card).queryByRole("img", { name: /lines added/ })).toBeNull();
    },
  );
});

describe("SidebarInboxCard — snooze affordance", () => {
  it("offers Snooze under the same guardrail as Settle", () => {
    for (const status of ["working", "permission"] as ActivePaneStatus[]) {
      renderCard({ status });
      expect(
        screen.queryByRole("button", { name: 'Snooze "Ship it"' }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: 'Settle "Ship it"' }),
      ).not.toBeInTheDocument();
      cleanup();
    }

    renderCard({ status: "review" });
    expect(
      screen.getByRole("button", { name: 'Snooze "Ship it"' }),
    ).toBeInTheDocument();
  });

  it("resolves the wake times when the menu opens, not when the card rendered", async () => {
    // Offsetting the real clock rather than freezing it keeps every timeout and
    // `waitFor` inside userEvent/testing-library moving forward normally.
    let offset = 0;
    const realNow = Date.now.bind(Date);
    const nowSpy = vi
      .spyOn(Date, "now")
      .mockImplementation(() => realNow() + offset);
    try {
      const { props } = renderCard();
      const trigger = screen.getByRole("button", { name: 'Snooze "Ship it"' });

      await userEvent.click(trigger);
      await userEvent.click(
        await screen.findByRole("menuitem", { name: /In 1 hour/ }),
      );
      const first = vi.mocked(props.onSnooze).mock.calls[0][1];

      // Time passes with the card still mounted and never re-rendered by a
      // clock tick. A preset resolved at render time would still be quoting
      // the old instant here.
      offset = 3 * HOUR;
      await userEvent.click(trigger);
      await userEvent.click(
        await screen.findByRole("menuitem", { name: /In 1 hour/ }),
      );
      const second = vi.mocked(props.onSnooze).mock.calls[1][1];

      expect(second - first).toBeGreaterThanOrEqual(3 * HOUR);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("names the concrete wake time beside each relative label", async () => {
    // Pinned to a Wednesday: on Sundays the "Next week" preset is
    // deliberately withheld (it would duplicate "Tomorrow"), and this test
    // is about the label, not that rule.
    const nowSpy = vi
      .spyOn(Date, "now")
      .mockReturnValue(new Date(2026, 5, 10, 12, 0, 0).getTime());
    try {
      renderCard();
      await userEvent.click(
        screen.getByRole("button", { name: 'Snooze "Ship it"' }),
      );

      const nextWeek = await screen.findByText("Next week");
      // "Next week" alone never says which day or hour; the absolute half is
      // what stops a deferral being a guess.
      expect(nextWeek.closest('[role="menuitem"]')?.textContent).toMatch(
        /Next week.+0?9[:.]00/,
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("keeps the hover cluster pinned open while the snooze menu is open", async () => {
    const { card } = renderCard();
    const trigger = screen.getByRole("button", { name: 'Snooze "Ship it"' });
    // The reveal rides the cluster the buttons share, not each button, so the
    // three actions can never half-appear.
    const cluster = trigger.parentElement!;
    // At rest the cluster is CSS-hidden and only revealed by hover/focus.
    expect(cluster.className).toContain("hidden");

    await userEvent.click(trigger);

    // With the menu open the reveal is state-driven, so the pointer leaving
    // the card can no longer collapse the trigger out from under it.
    expect(cluster.className).not.toContain("hidden");
    expect(cluster.className).toContain("flex");
    // The menu portal owns pointer/focus now, but the row must stay visually
    // restored for the duration of that interaction.
    // The open menu hides the row from assistive tech, so query the node.
    expect(card.querySelector('[data-slot="project-tag"]')!.className).not.toContain(
      "opacity-60",
    );
    expect(within(card).getByText("Ship it").className).toMatch(
      /(^|\s)text-foreground(\s|$)/,
    );
    expect(within(card).getByText("Ship it").className).not.toContain(
      "text-subtle-foreground",
    );
  });

  it("snoozes to the chosen preset's instant without activating the workspace", async () => {
    const { props } = renderCard();
    await userEvent.click(
      screen.getByRole("button", { name: 'Snooze "Ship it"' }),
    );
    await userEvent.click(await screen.findByText("Tomorrow"));

    const [id, until] = vi.mocked(props.onSnooze).mock.calls[0];
    expect(id).toBe("ws-1");
    // Tomorrow morning, not an arithmetic day from now.
    expect(new Date(until).getHours()).toBe(9);
    expect(activateWorkspace).not.toHaveBeenCalled();
  });
});

describe("SidebarInboxCard — unread / woke", () => {
  it("marks an unread card with a heavier title and no extra dot", () => {
    // The assertion is the *relationship* — unread outweighs read — not the
    // two weights, which belong to the type scale.
    const weightOf = (el: HTMLElement) => {
      const scale: Record<string, number> = {
        "font-normal": 400,
        "font-medium": 500,
        "font-semibold": 600,
        "font-bold": 700,
      };
      const hit = Array.from(el.classList).find((c) => c in scale);
      return hit ? scale[hit] : 400;
    };

    const { card } = renderCard({ unread: true });
    expect(card).toHaveAttribute("data-unread", "true");
    const unreadWeight = weightOf(screen.getByText("Ship it"));
    expect(screen.getByText("Unread:")).toHaveClass("sr-only");
    expect(card.querySelector(".rounded-full.bg-accent-ember")).toBeNull();

    cleanup();
    const read = renderCard();
    expect(read.card).not.toHaveAttribute("data-unread");
    expect(weightOf(screen.getByText("Ship it"))).toBeLessThan(unreadWeight);
  });

  it("shows the woke pill on an unread card", () => {
    const { card } = renderCard({ unread: true, woke: true });
    expect(
      screen.getByLabelText('"Ship it" woke from snooze'),
    ).toBeInTheDocument();
    expect(card).toHaveAttribute("data-unread", "true");
  });

  it("keeps inline actions out of Tab order and opens the menu with Shift+F10", async () => {
    const { card } = renderCard({ status: "review" });
    for (const name of ['Pin "Ship it" to top', 'Snooze "Ship it"', 'Settle "Ship it"']) {
      expect(screen.getByRole("button", { name })).toHaveAttribute("tabindex", "-1");
    }
    expect(card).toHaveAttribute("aria-description", "Shift+F10 for actions");

    card.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    expect(await screen.findByText("Rename workspace")).toBeInTheDocument();
  });

  it("offers Mark unread only while the card is read", async () => {
    const { props, card } = renderCard();
    await userEvent.pointer({ keys: "[MouseRight]", target: card });
    await userEvent.click(await screen.findByText("Mark unread"));
    expect(props.onMarkUnread).toHaveBeenCalledWith("ws-1");

    cleanup();
    const alreadyUnread = renderCard({ unread: true });
    await userEvent.pointer({
      keys: "[MouseRight]",
      target: alreadyUnread.card,
    });
    expect(await screen.findByText("Rename workspace")).toBeInTheDocument();
    expect(screen.queryByText("Mark unread")).not.toBeInTheDocument();
  });
});

describe("SidebarInboxCard — multi-select", () => {
  it("activates on a plain click and collapses the selection to this card", async () => {
    const { props, card } = renderCard();
    await userEvent.click(card);
    expect(props.onSelect).toHaveBeenCalledWith("ws-1", "single");
    expect(activateWorkspace).toHaveBeenCalledWith("ws-1");
  });

  it("selects without activating on a modified click", async () => {
    const { props, card } = renderCard();

    // fireEvent rather than userEvent: the modifier has to ride on the click
    // itself, and userEvent's held-key state does not survive between its
    // one-shot top-level calls.
    fireEvent.click(card, { ctrlKey: true });
    expect(props.onSelect).toHaveBeenLastCalledWith("ws-1", "toggle");

    fireEvent.click(card, { metaKey: true });
    expect(props.onSelect).toHaveBeenLastCalledWith("ws-1", "toggle");

    fireEvent.click(card, { shiftKey: true });
    expect(props.onSelect).toHaveBeenLastCalledWith("ws-1", "range");

    expect(activateWorkspace).not.toHaveBeenCalled();
  });

  it("renders selection distinctly from the active treatment", () => {
    const { container } = renderCard({ selected: true, isActive: false });
    const card = container.querySelector("[data-inbox-card]");
    expect(card).toHaveAttribute("data-selected", "true");
    // A ring in the stronger line over the soft fill: selection never shares
    // the active row's one signal.
    expect(card?.className).toContain("ring-line-strong");
    expect(card?.className).toContain("bg-sel");
  });

  it("tells assistive tech which card is the open workspace", () => {
    const { container, unmount } = renderCard({ isActive: true });
    expect(container.querySelector("[data-inbox-card]")).toHaveAttribute(
      "aria-current",
      "page",
    );
    unmount();
    const other = renderCard({ isActive: false });
    expect(
      other.container.querySelector("[data-inbox-card]"),
    ).not.toHaveAttribute("aria-current");
  });
});

describe("SidebarInboxCard — bright and dim", () => {
  // Prominence is reserved for rows that want a human: the one you are in,
  // needs-you, done-review, unread, woke, and anything ticked for a bulk
  // action. A quietly-working agent and an idle row you have already read sit
  // back in the quiet ink, and hover/focus brings the title straight back.
  //
  // Dim is a colour, never an opacity on the row — that is what lets the
  // status word stay exempt, so a background row still says out loud what its
  // agent is doing.
  it("dims a quietly-working row's title with the quiet ink, not opacity", () => {
    const { card } = renderCard({ status: "working" });
    expect(card).toHaveAttribute("data-receded", "true");
    expect(card.className).not.toMatch(/(^|\s)opacity-/);
    const title = screen.getByText("Ship it");
    expect(title.className).toMatch(/(^|\s)text-subtle-foreground(\s|$)/);
    expect(title.className).toContain("font-normal");
    expect(title.className).toContain("group-hover/card:text-foreground");
    expect(title.className).not.toMatch(/opacity/);
  });

  it("keeps the working word at full strength on a dim row", () => {
    const { container } = renderCard({ status: "working" });
    const readout = container.querySelector('[data-row-status="working"]')!;
    expect(readout.className).toContain("text-foreground");
    expect(readout.className).not.toContain("text-subtle-foreground");
    expect(screen.getByText("Working")).toHaveClass("font-medium");
  });

  it("quiets a dim row's badges with opacity and defers the PR colour to hover", () => {
    renderCard({
      status: "working",
      workspace: makeWorkspace({
        pr_number: 87,
        pr_state: "open",
        pr_url: "https://example.test/pr/87",
      }),
    });

    const tag = screen.getByRole("img", { name: "myapp" });
    expect(tag.className).toContain("opacity-60");
    expect(tag.className).toContain("group-hover/card:opacity-100");

    const pr = screen.getByRole("button", { name: "Pull request #87 — open" });
    expect(pr.className).toContain("text-subtle-foreground");
    expect(pr.className).toContain("group-hover/card:text-status-open");
    expect(pr.className).not.toMatch(/(^|\s)text-status-open\b/);
    expect(pr.querySelector("svg")?.getAttribute("class")).toContain(
      "text-current",
    );
  });

  it("dims an idle row and its time together", () => {
    useSidebarDensityStore.setState({ settledAt: { "ws-1": 0 } });
    const { container } = renderCard({ status: null, now: 26 * 60_000 });

    expect(screen.getByText("Ship it").className).toMatch(
      /(^|\s)text-subtle-foreground(\s|$)/,
    );
    const time = screen.getByText("26m");
    expect(time).toHaveClass("text-subtle-foreground", "tabular-nums");
    expect(container.querySelector('[data-row-status="idle"]')).toHaveTextContent("Idle");
  });

  it("dims the linked issue on a dim working row", () => {
    renderCard({
      status: "working",
      workspace: makeWorkspace({
        linked_issue: { number: 42, title: "Fix it", state: "Open", labels: [] },
      }),
    });

    const chip = screen.getByText("#42").closest("button")!;
    // The quiet ink, not an opacity: text is never faded.
    expect(chip.className).toContain("text-subtle-foreground");
    expect(chip.className).not.toMatch(/\bopacity-\d/);
    expect(chip.className).toContain("group-hover/card:text-muted-foreground");
    expect(chip.className).toContain("group-focus-within/card:text-muted-foreground");
  });

  it("keeps the resting pin marker quiet", () => {
    const { container } = renderCard({ pinned: true, status: "working" });
    // An SVG node, so `className` is an SVGAnimatedString — read the attribute.
    const marker = container.querySelector('[aria-label="Pinned workspace"]')!;
    expect(marker.getAttribute("class") ?? "").toContain("text-subtle-foreground");
  });

  it("dims a monitoring row while its word keeps its tone", () => {
    const { card, container } = renderCard({ status: "monitoring" as ActivePaneStatus });
    expect(card).toHaveAttribute("data-receded", "true");
    const readout = container.querySelector('[data-row-status="monitoring"]')!;
    expect(readout.className).toContain("text-muted-foreground");
    expect(readout).toHaveTextContent("Monitoring");
  });

  it("keeps every row that wants a human bright", () => {
    const cases: Array<[string, Partial<CardProps>]> = [
      ["the workspace you are in", { isActive: true, status: "working" }],
      [
        "a row ticked for a bulk action",
        { selected: true, status: "working" },
      ],
      ["unread agent output", { unread: true, status: "working" }],
      ["a row just back from a snooze", { woke: true, status: null }],
      ["an agent blocked on you", { status: "permission" as ActivePaneStatus }],
      [
        "work finished and waiting on a review",
        { status: "review" as ActivePaneStatus },
      ],
    ];

    for (const [label, overrides] of cases) {
      const { card } = renderCard(overrides);
      expect(card, label).not.toHaveAttribute("data-receded");
      const title = screen.getByText("Ship it");
      expect(title.className, label).toMatch(/(^|\s)text-foreground(\s|$)/);
      expect(title.className, label).toContain("font-semibold");
      expect(
        screen.getByRole("img", { name: "myapp" }).className,
        label,
      ).not.toContain("opacity-60");
      cleanup();
    }
  });

  it("keeps semantic colours on the workspace currently being viewed", () => {
    renderCard({
      isActive: true,
      status: "review",
      workspace: makeWorkspace({
        git_additions: 8,
        git_deletions: 3,
        pr_number: 12,
        pr_state: "open",
        pr_url: "https://example.test/pr/12",
      }),
    });

    expect(screen.getByText("Ship it").className).toContain("text-foreground");
    expect(screen.getByText("+8")).toHaveClass("text-ok");
    expect(screen.getByText("−3")).toHaveClass("text-bad");
    expect(
      screen.getByRole("button", { name: "Pull request #12 — open" }).className,
    ).toContain("text-status-open");
  });
});

describe("SidebarInboxCard — working status", () => {
  it("uses a static workspace mark instead of an animated one", () => {
    const { container } = renderCard({ status: "working" });

    expect(
      container.querySelector("[data-workspace-working-icon]"),
    ).toBeInTheDocument();
    expect(container.querySelector('[data-slot="spinner"]')).not.toBeInTheDocument();
    expect(screen.getByText("Working")).toBeInTheDocument();
  });
});

describe("SidebarInboxCard — status line alignment", () => {
  // jsdom does not lay out, so these assert the DOM contract that *produces*
  // the alignment rather than the pixels: the status and detail flow from the
  // left, the detail absorbs the slack, and everything after it is pinned
  // right, with the trailing cluster last.
  it("puts the PR after the flexible detail so it right-aligns", () => {
    const { container } = renderCard({
      workspace: makeWorkspace({
        pr_number: 219,
        pr_state: "open",
        pr_url: "https://example.test/pr/219",
      }),
    });
    const children = [...metaLine(container).children];
    const spacer = children.findIndex((c) => c.className.includes("flex-1"));
    const chip = children.findIndex(
      (c) => c.getAttribute("aria-label") === "Pull request #219 — open",
    );
    expect(spacer).toBeGreaterThanOrEqual(0);
    expect(chip).toBeGreaterThan(spacer);
    expect(children[0]).toHaveTextContent("Idle");
  });

  it("shows the stack glyph and its size for a single stack", () => {
    const { container } = renderCard({
      workspace: makeWorkspace({
        pr_number: 1,
        pr_state: "open",
        prs: [
          { number: 1, state: "OPEN", url: "u1", head_branch: "a", base_branch: "main" },
          { number: 2, state: "OPEN", url: "u2", head_branch: "b", base_branch: "a" },
          { number: 3, state: "OPEN", url: "u3", head_branch: "c", base_branch: "b" },
        ],
      } as unknown as Partial<WorkspaceSnapshot>),
    });
    const stack = container.querySelector("[data-pr-stack-icon]");
    expect(stack).not.toBeNull();
    expect(stack!.parentElement).toHaveTextContent(/^3$/);
  });

  it("reserves the trailing column so a bare row still aligns", () => {
    const { container } = renderCard({
      workspace: makeWorkspace({ pr_number: 1, pr_state: "open" }),
    });
    const children = [...metaLine(container).children];
    const trailing = children[children.length - 1] as HTMLElement;

    expect(trailing).toHaveAttribute("data-meta-trailing");
    expect(trailing.style.minWidth).toBe(`${META_CLUSTER_MIN_WIDTH}px`);
    expect(trailing.className).toContain("justify-end");
  });

  it("honours the width the list reserved rather than its own content", () => {
    const { container } = renderCard({
      workspace: makeWorkspace({ pr_number: 1, pr_state: "open" }),
      metaClusterMinWidth: 46,
    });
    const children = [...metaLine(container).children];
    const trailing = children[children.length - 1] as HTMLElement;
    expect(trailing.style.minWidth).toBe("46px");
  });

  it("still renders the trailing indicators it owns", () => {
    const { container } = renderCard({
      workspace: makeWorkspace({ notification_count: 3 }),
    });
    const children = [...metaLine(container).children];
    const trailing = children[children.length - 1];
    expect(trailing).toHaveTextContent("3");
  });
});

describe("SidebarInboxCard — pin affordance", () => {
  it("offers Pin on every card, guardrail or not", () => {
    // Pin is the one action with no lifecycle guardrail: it changes where a
    // card is shown, never whether its agent is interruptible. A working or
    // blocked card that offered nothing at all would also have no way out of
    // the context menu, which is where this gesture used to be buried.
    for (const status of [
      null,
      "working",
      "permission",
      "review",
    ] as (ActivePaneStatus | null)[]) {
      renderCard({ status });
      expect(
        screen.getByRole("button", { name: 'Pin "Ship it" to top' }),
      ).toBeInTheDocument();
      cleanup();
    }
  });

  it("pins without activating the workspace", async () => {
    const { props } = renderCard({ onPin: vi.fn() });
    await userEvent.click(
      screen.getByRole("button", { name: 'Pin "Ship it" to top' }),
    );
    expect(props.onPin).toHaveBeenCalledWith("ws-1");
    expect(activateWorkspace).not.toHaveBeenCalled();
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  it("turns into Unpin once the card is pinned", async () => {
    const { props } = renderCard({ pinned: true, onUnpin: vi.fn() });
    expect(
      screen.queryByRole("button", { name: 'Pin "Ship it" to top' }),
    ).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: 'Unpin "Ship it"' }),
    );
    expect(props.onUnpin).toHaveBeenCalledWith("ws-1");
    expect(activateWorkspace).not.toHaveBeenCalled();
  });

  it("hides the resting pin marker under the pointer", () => {
    // The revealed cluster carries its own pin glyph, so leaving the marker up
    // would draw two pins on one row.
    const { container } = renderCard({ pinned: true });
    // An SVG node, so `className` is an SVGAnimatedString — read the attribute.
    const marker = container.querySelector('[aria-label="Pinned workspace"]')!;
    const classes = marker.getAttribute("class") ?? "";
    expect(classes).toContain("group-hover/card:hidden");
    expect(classes).toContain("group-focus-within/card:hidden");
  });

  it("swaps only the time for the actions under the pointer, never the status", () => {
    useSidebarDensityStore.setState({
      statusSince: { "ws-1": { status: "working", at: 0 } },
    });
    const { container } = renderCard({ status: "working", now: 5 * 60_000 });
    const readout = container.querySelector('[data-row-status="working"]')!;
    expect(readout.className).not.toContain("group-hover/card:hidden");
    const time = container.querySelector("[data-row-time]")!;
    expect(time.className).toContain("group-hover/card:hidden");
    const actions = container.querySelector("[data-row-actions]")!;
    expect(actions.className).toContain("group-hover/card:flex");
  });
});

describe("SidebarInboxCard — running-process indicator", () => {
  it("names the port it found", () => {
    renderCard({ runningPort: 5173 });
    expect(
      screen.getByRole("img", { name: "Long-running process on :5173" }),
    ).toBeInTheDocument();
  });

  it("stays absent when nothing is listening", () => {
    renderCard();
    expect(
      screen.queryByRole("img", { name: /Long-running process/ }),
    ).toBeNull();
  });

  it("sits inside the trailing cluster, ahead of the provider marks", () => {
    const { container } = renderCard({ runningPort: 3000 });
    const children = [...metaLine(container).children];
    const trailing = children[children.length - 1];
    const indicator = screen.getByRole("img", {
      name: "Long-running process on :3000",
    });
    expect(trailing.contains(indicator)).toBe(true);
    expect(trailing.firstElementChild).toBe(indicator);
  });
});

describe("SidebarInboxCard — device label", () => {
  it("names the device on the status line, ahead of the PR", () => {
    hosts = [{ id: 7, name: "zeus" }];
    const { container } = renderCard({
      workspace: makeWorkspace({
        host_id: 7,
        pr_number: 4,
        pr_state: "open",
        pr_url: "https://example.test/pr/4",
      }),
    });
    const line = metaLine(container);
    const label = within(line).getByRole("img", { name: "Runs on zeus" });

    expect(label).toHaveAttribute("title", "Runs on zeus");
    expect(label).toHaveTextContent("zeus");
    const children = [...line.children];
    const pr = children.findIndex((c) => c.getAttribute("aria-label")?.startsWith("Pull request #4"));
    expect(children.indexOf(label)).toBeLessThan(pr);
  });

  it("falls back to a neutral name before the device list loads", () => {
    renderCard({ workspace: makeWorkspace({ host_id: 7 }) });
    expect(
      screen.getByRole("img", { name: "Runs on Another device" }),
    ).toBeInTheDocument();
  });

  it("shows nothing on a local row", () => {
    hosts = [{ id: 7, name: "zeus" }];
    renderCard();
    expect(screen.queryByRole("img", { name: /^Runs on/ })).toBeNull();
  });
});

describe("SidebarInboxCard — provider logos", () => {
  const chatSurface = {
    root: { kind: "agent_chat", provider: "claude", pane_id: "p1" },
  };

  it("puts the logos at the end of the status line, in the trailing cluster", () => {
    const { container } = renderCard({
      workspace: makeWorkspace({
        git_branch: null,
        surfaces: [chatSurface],
      } as unknown as Partial<WorkspaceSnapshot>),
    });
    const trailing = container.querySelector("[data-meta-trailing]")!;
    expect(trailing.querySelector('[data-slot="provider-logo-stack"]')).not.toBeNull();
  });

  it("drains the colour from a dim row's logos and gives it back on hover", () => {
    const workspace = makeWorkspace({
      surfaces: [chatSurface],
    } as unknown as Partial<WorkspaceSnapshot>);
    const { container, unmount } = renderCard({ status: "working", workspace });
    const dim = container.querySelector('[data-slot="provider-logo-stack"]')!;
    expect(dim.className).toContain("grayscale");
    expect(dim.className).toContain("opacity-45");
    expect(dim.className).toContain("group-hover/card:grayscale-0");
    expect(dim.className).toContain("group-focus-within/card:opacity-100");
    unmount();

    const bright = renderCard({ status: "review", workspace }).container.querySelector(
      '[data-slot="provider-logo-stack"]',
    )!;
    expect(bright.className).not.toMatch(/(^|\s)grayscale(\s|$)/);
    expect(bright.className).not.toContain("opacity-45");
  });
});

describe("SidebarInboxCard — another machine's workspace", () => {
  const machine = { name: "ai-node", live: true };

  it("names the machine on the status line", () => {
    const { container } = renderCard({ machine });
    const marker = within(metaLine(container)).getByRole("img", { name: "Runs on ai-node" });
    expect(marker).toHaveAttribute("title", "Runs on ai-node");
    expect(marker).toHaveTextContent("ai-node");
  });

  it("says when the machine is offline", () => {
    renderCard({ machine: { name: "studio", live: false } });
    expect(screen.getByRole("img", { name: "Runs on studio (offline)" })).toBeInTheDocument();
  });

  it("leaves the last observed blocker timestamp intact while offline", () => {
    const workspace = makeWorkspace({ workspace_id: "studio/ws-1" });
    const mark = { status: "permission" as const, at: 100 };
    useSidebarDensityStore.setState({ statusSince: { [workspace.workspace_id]: mark } });

    renderCard({ workspace, machine: { name: "studio", live: false }, status: null });

    expect(screen.queryByText("Needs you")).toBeNull();
    expect(useSidebarDensityStore.getState().statusSince[workspace.workspace_id]).toEqual(mark);
  });

  it("offers no local lifecycle actions and does not open locally", async () => {
    const { props, card } = renderCard({ machine, status: "review" });
    expect(screen.queryByRole("button", { name: /^Settle/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Pin/ })).toBeNull();
    expect(within(card).getByText("Done")).toBeInTheDocument();
    await userEvent.click(card);
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(activateWorkspace).not.toHaveBeenCalled();
  });

  // The local backend cannot resolve another machine's workspace id, so the
  // linked-issue chip must not open the popover that looks the issue up.
  it("shows the linked issue without asking the local backend for it", async () => {
    renderCard({
      machine,
      workspace: makeWorkspace({
        workspace_id: "device-2/ws-1",
        linked_issue: { number: 42, title: "Fix it", state: "Open", labels: [] },
      }),
    });

    const chip = screen.getByText("#42");
    expect(chip.closest("button")).toBeNull();
    await userEvent.click(chip);
    expect(getGithubIssue).not.toHaveBeenCalled();
    expect(screen.queryByTestId("issue-detail-content")).toBeNull();
  });
});

describe("metaClusterWidth", () => {
  it("never reserves less than the widest single indicator", () => {
    expect(metaClusterWidth(0, false)).toBe(META_CLUSTER_MIN_WIDTH);
    expect(metaClusterWidth(1, false)).toBe(META_CLUSTER_MIN_WIDTH);
  });

  it("grows with the busiest card in the list, not with each card", () => {
    // 3 overlapping logos: one 14px logo plus two 13px steps.
    expect(metaClusterWidth(3, false)).toBe(40);
    // …plus the 12px run glyph and one gap.
    expect(metaClusterWidth(3, true)).toBe(58);
  });

  it("charges no gap for a run indicator standing alone", () => {
    expect(metaClusterWidth(0, true)).toBe(META_CLUSTER_MIN_WIDTH);
  });
});

describe("SidebarInboxCard — memo boundary", () => {
  it("is wrapped in React.memo", () => {
    // The behavioral half of this guarantee — that the inbox actually hands
    // the card reference-stable props, so the boundary bails out — is asserted
    // in `sidebar-inbox-delta.test.tsx`. This is the other half: the boundary
    // exists at all. Losing the wrapper would silently restore "every card
    // re-renders on every backend tick", with no failing render assertion
    // anywhere to catch it.
    expect(
      (SidebarInboxCard as unknown as { $$typeof?: symbol }).$$typeof,
    ).toBe(Symbol.for("react.memo"));
  });
});

describe("SidebarInboxCard — working duration", () => {
  it("shows the elapsed working time beside the status", () => {
    useSidebarDensityStore.setState({
      statusSince: { "ws-1": { status: "working", at: 0 } },
    });

    renderCard({ status: "working", now: 12 * 60_000 });

    expect(screen.getByRole("status")).toHaveTextContent("Working");
    expect(screen.getByText("12m")).toHaveClass("tabular-nums");
    expect(screen.getByText("12m")).not.toHaveClass("font-mono");
    expect(screen.getByText("12m")).toHaveAttribute("aria-hidden", "true");
  });

  it("does not reuse a timestamp from another agent state", () => {
    useSidebarDensityStore.setState({
      statusSince: { "ws-1": { status: "permission", at: 0 } },
    });

    renderCard({ status: "working", now: 12 * 60_000 });

    expect(screen.queryByText("12m")).not.toBeInTheDocument();
  });
});

describe("SidebarInboxCard — monitoring status", () => {
  // Monitoring is a live state, so its word keeps its tone on a dim row, and
  // it is calm: an eye, never a spinner or a pulse.
  it("shows the eye and the word in the secondary ink", () => {
    const { container } = renderCard({ status: "monitoring" as ActivePaneStatus });
    const readout = container.querySelector('[data-row-status="monitoring"]')!;
    expect(readout.className).toContain("text-muted-foreground");
    expect(readout).toHaveTextContent("Monitoring");
    const symbol = readout.querySelector('[data-slot="status-symbol"]')!;
    expect(symbol.getAttribute("data-status-kind")).toBe("monitoring");
    expect(symbol.getAttribute("class") ?? "").not.toMatch(/spin|animate|pulse/);
  });

  // Settle/Snooze are guarded only against live and blocked agents. A
  // workspace left babysitting CI is exactly the kind of thing a user parks.
  it("still offers Settle and Snooze", () => {
    renderCard({ status: "monitoring" as ActivePaneStatus });
    expect(
      screen.getByRole("button", { name: 'Settle "Ship it"' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: 'Snooze "Ship it"' }),
    ).toBeInTheDocument();
  });
});
