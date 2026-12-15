/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

import type {
  ChatViewItem,
  PermissionRequestItem,
  SubagentRunItem,
  WorkflowRunItem,
  SubagentView,
  UsageLimitState,
} from "@/lib/agent-chat/types";
import { toast } from "@/lib/toast";

import {
  ComposerStrip,
  STRIP_ROW_HEIGHT,
  type StripGoal,
  type StripOccupant,
  type StripRow,
} from "./ComposerStrip";
import { COMPOSER_STRIP_SURFACE } from "./composer-surface";
import {
  approvalOccupant,
  queuedMessages,
  queuedOccupant,
  sessionErrorOccupant,
  useMonitoringOccupant,
  useSubagentOccupant,
  useUsageLimitOccupant,
  remoteTasksOccupant,
} from "./use-composer-strip-occupants";

vi.mock("@/lib/toast", () => ({ toast: { error: vi.fn() } }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function subagent(overrides: Partial<SubagentView>): SubagentView {
  return {
    id: "s1",
    name: "Subagent",
    status: "running",
    items: [],
    toneIndex: 0,
    ...overrides,
  };
}

function card(id: string, subagents: SubagentView[]): SubagentRunItem {
  return { kind: "subagent_run", id, seq: 0, turn_id: "t1", subagents };
}

function queuedMsg(queuedId: string, text: string): ChatViewItem {
  return {
    kind: "user_message",
    id: `um-${queuedId}`,
    seq: 1,
    text,
    queued: { queuedId },
  };
}

function errorNotice(message: string): ChatViewItem {
  return {
    kind: "runtime_notice",
    id: "notice-1",
    seq: 2,
    message,
    severity: "error",
  };
}

interface HarnessProps {
  messages?: ChatViewItem[];
  threadId?: string | null;
  streaming?: boolean;
  onJump?: (cardId: string) => void;
  monitoring?: boolean;
  reason?: string | null;
  onStop?: () => void | Promise<void>;
  onEdit?: (queuedId: string, text: string) => void;
}

/** Mirrors AgentChatPane's wiring: every occupant source feeding one strip. */
function Harness({
  messages = [],
  threadId = "t1",
  streaming = true,
  onJump = () => {},
  monitoring = false,
  reason = null,
  onStop = () => {},
  onEdit,
}: HarnessProps) {
  const sub = useSubagentOccupant({ messages, threadId, streaming, onJump });
  const mon = useMonitoringOccupant({ monitoring, reason, threadId, onStop });
  return (
    <ComposerStrip
      occupants={[
        sessionErrorOccupant(messages, streaming),
        mon,
        sub,
        queuedOccupant(queuedMessages(messages), onEdit),
      ]}
    />
  );
}

const rows = () => screen.queryAllByTestId("composer-strip-row");
/** The Working symbol: the vocabulary's turning arc. */
const spinners = () => document.querySelectorAll('[data-status-kind="working"]');

describe("ComposerStrip — shell", () => {
  it("renders nothing with no occupants", () => {
    const { container } = render(<Harness />);
    expect(container.firstChild).toBeNull();
  });

  it("sits above the box as quiet rows (no border, seam or tint), marking monitoring with the still eye", () => {
    render(<Harness monitoring />);
    const strip = screen.getByTestId("composer-strip");
    const shell = screen.getByTestId("composer-strip-shell");
    expect(strip).toContainElement(shell);
    // On the panel itself; never tinted per occupant.
    expect(shell.className).toContain(COMPOSER_STRIP_SURFACE);
    for (const cls of shell.className.split(/\s+/)) {
      expect(cls).not.toMatch(/^(border|rounded|-?mb-|shadow)/);
    }
    const row = rows()[0];
    expect(row.firstElementChild?.className).toContain(STRIP_ROW_HEIGHT);
    // Monitoring carries the still Monitoring eye.
    const mark = screen.getByTestId("composer-strip-monitoring-dot");
    const symbol = mark.querySelector('[data-slot="status-symbol"]');
    expect(symbol).toHaveAttribute("data-status-kind", "monitoring");
    expect(symbol?.getAttribute("class")).not.toContain("animate");
  });

  it("carries live work in the row's own symbol, with no sweep on the edge", () => {
    const { rerender } = render(<Harness monitoring />);
    expect(screen.queryByTestId("composer-strip-sweep")).toBeNull();
    rerender(
      <Harness
        messages={[card("run-1", [subagent({ id: "a" })])]}
      />,
    );
    expect(screen.queryByTestId("composer-strip-sweep")).toBeNull();
    expect(spinners()).toHaveLength(1);
  });
});

describe("ComposerStrip — list", () => {
  const busy: ChatViewItem[] = [
    card("run-1", [
      subagent({ id: "a", name: "Explore" }),
      subagent({ id: "b", name: "Implement" }),
    ]),
    queuedMsg("q-1", "and then run the tests"),
  ];

  it("collapsed shows exactly one row — the highest-priority occupant — plus a +n chip", () => {
    render(<Harness messages={busy} monitoring reason="CI on PR #482" />);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toHaveAttribute("data-kind", "monitoring");
    expect(rows()[0]).toHaveTextContent("CI on PR #482");
    // 2 subagents + 1 queued message behind the lead.
    expect(screen.getByTestId("composer-strip-toggle")).toHaveTextContent("+3");
  });

  it("orders error > monitoring > running > queued", () => {
    const { rerender } = render(
      <Harness
        messages={[...busy, errorNotice("Session error: sidecar exited")]}
        streaming={false}
        monitoring
      />,
    );
    expect(rows()[0]).toHaveAttribute("data-kind", "error");
    expect(rows()[0]).toHaveTextContent("sidecar exited");
    expect(rows()[0]).not.toHaveTextContent("Session error: sidecar");

    rerender(<Harness messages={busy} />);
    expect(rows()[0]).toHaveAttribute("data-kind", "running");
    expect(rows()[0]).toHaveTextContent("2 subagents running");
  });

  it("opens in place with one row per pending item, each with its own action", () => {
    const onJump = vi.fn();
    const onEdit = vi.fn();
    render(<Harness messages={busy} onJump={onJump} onEdit={onEdit} />);
    fireEvent.click(screen.getByTestId("composer-strip-toggle"));

    expect(screen.getByTestId("composer-strip")).toHaveAttribute("data-open");
    expect(rows().map((r) => r.getAttribute("data-kind"))).toEqual([
      "running",
      "running",
      "queued",
    ]);
    const list = screen.getByRole("list", { name: "Pending activity" });
    expect(list.className).toContain("max-h-31.5");
    expect(list.className).toContain("overflow-y-auto");
    expect(list.className).toContain("gap-0.5");

    fireEvent.click(within(rows()[1]).getByRole("button", { name: "Jump" }));
    expect(onJump).toHaveBeenCalledWith("run-1");
    fireEvent.click(within(rows()[2]).getByRole("button", { name: "Edit" }));
    expect(onEdit).toHaveBeenCalledWith("q-1", "and then run the tests");
    // Actions never close the list — only the user's toggle does.
    expect(screen.getByTestId("composer-strip")).toHaveAttribute("data-open");
  });

  it("only the chip or Escape closes it; arrivals and completions leave it open", () => {
    const { rerender } = render(<Harness messages={busy} />);
    fireEvent.click(screen.getByTestId("composer-strip-toggle"));

    rerender(<Harness messages={busy} monitoring />);
    expect(screen.getByTestId("composer-strip")).toHaveAttribute("data-open");
    rerender(<Harness messages={[queuedMsg("q-1", "later")]} />);
    expect(screen.getByTestId("composer-strip")).toHaveAttribute("data-open");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByTestId("composer-strip")).not.toHaveAttribute("data-open");

    rerender(<Harness messages={busy} />);
    fireEvent.click(screen.getByTestId("composer-strip-toggle"));
    fireEvent.click(screen.getByTestId("composer-strip-toggle"));
    expect(screen.getByTestId("composer-strip")).not.toHaveAttribute("data-open");
  });

  it("leaves Escape to the page above it while its workspace is inert", () => {
    // A utility page (Pull requests, Usage, …) covers the workspace and
    // marks it `inert`. Claiming Escape there would leave the page open.
    const { container } = render(
      <div inert>
        <Harness messages={busy} />
      </div>,
    );
    fireEvent.click(screen.getByTestId("composer-strip-toggle"));
    const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(within(container).getByTestId("composer-strip")).toHaveAttribute("data-open");
  });

  it("closes when the list empties, and stays closed when work returns", () => {
    const { rerender } = render(<Harness messages={busy} />);
    fireEvent.click(screen.getByTestId("composer-strip-toggle"));
    rerender(<Harness messages={[]} streaming={false} />);
    // The finished flash still occupies the strip for a moment.
    rerender(<Harness messages={[]} threadId="t2" />);
    expect(screen.queryByTestId("composer-strip")).toBeNull();
    rerender(<Harness messages={busy} threadId="t2" />);
    expect(screen.getByTestId("composer-strip")).not.toHaveAttribute("data-open");
  });
});

describe("ComposerStrip — subagents", () => {
  it("stays hidden while the matching transcript work-log row is visible", async () => {
    class VisibleIntersectionObserver {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        this.callback(
          [{ isIntersecting: true, target } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
      readonly root = null;
      readonly rootMargin = "0px";
      readonly thresholds = [0];
    }
    vi.stubGlobal("IntersectionObserver", VisibleIntersectionObserver);
    render(
      <>
        <div data-subagent-card="run-1">
          <span data-subagent-run-id="run-1" />
        </div>
        <Harness messages={[card("run-1", [subagent({ id: "a" })])]} />
      </>,
    );
    await waitFor(() => {
      expect(screen.queryByTestId("composer-strip")).toBeNull();
    });
  });

  it("single running: summary row with a Jump chip", () => {
    const onJump = vi.fn();
    render(
      <Harness
        messages={[card("run-1", [subagent({ id: "a", name: "Verify" })])]}
        onJump={onJump}
      />,
    );
    expect(screen.getByText("1 subagent running")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-strip-toggle")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Jump" }));
    expect(onJump).toHaveBeenCalledWith("run-1");
  });

  it("flattens running subagents with from-labels when several cards run", () => {
    render(
      <Harness
        messages={[
          card("run-1", [subagent({ id: "a", name: "Explore" })]),
          card("run-2", [subagent({ id: "b", name: "Implement" })]),
        ]}
      />,
    );
    fireEvent.click(screen.getByTestId("composer-strip-toggle"));
    expect(rows()[0]).toHaveTextContent("Explore");
    expect(rows()[0]).toHaveTextContent("from task 1");
    expect(rows()[1]).toHaveTextContent("Implement");
    expect(rows()[1]).toHaveTextContent("from task 2");
  });

  it("flashes finished for 2.5s after an observed transition, with a Jump", () => {
    vi.useFakeTimers();
    const onJump = vi.fn();
    const running = [card("run-1", [subagent({ id: "a" })])];
    const finished = [card("run-1", [subagent({ id: "a", status: "completed" })])];
    const { rerender } = render(<Harness messages={running} onJump={onJump} />);
    rerender(<Harness messages={finished} onJump={onJump} />);

    expect(rows()[0]).toHaveAttribute("data-kind", "finished");
    expect(screen.getByText("Subagents finished")).toBeInTheDocument();
    expect(spinners()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Jump" }));
    expect(onJump).toHaveBeenCalledWith("run-1");

    act(() => {
      vi.advanceTimersByTime(2500);
    });
    expect(screen.queryByTestId("composer-strip")).toBeNull();
  });

  it("does not flash on mount or on a switch to an idle thread", () => {
    const idle = [card("run-1", [subagent({ id: "a", status: "completed" })])];
    const { rerender } = render(<Harness messages={idle} />);
    expect(screen.queryByTestId("composer-strip")).toBeNull();

    rerender(
      <Harness messages={[card("run-2", [subagent({ id: "b" })])]} threadId="a" />,
    );
    rerender(<Harness messages={idle} threadId="b" />);
    expect(screen.queryByTestId("composer-strip")).toBeNull();
  });

  it("ignores a background task once the run is over", () => {
    const messages = [
      card("run-1", [subagent({ id: "bg", backgroundTask: true })]),
    ];
    const { rerender } = render(<Harness messages={messages} />);
    expect(screen.getByText("1 subagent running")).toBeInTheDocument();
    rerender(<Harness messages={messages} streaming={false} />);
    expect(screen.queryByText("1 subagent running")).toBeNull();
  });

  it("marks the summary with one spinner and gives each opened row its own", () => {
    function tool(name: string, input: unknown = {}) {
      return {
        kind: "tool_call" as const,
        id: `tc-${name}`,
        seq: 1,
        tool_use_id: `tu-${name}`,
        tool_name: name,
        input,
        status: "running" as const,
        result_content: null,
        approval_request_id: null,
      };
    }
    render(
      <Harness
        messages={[
          card("run-1", [
            subagent({ id: "a", items: [tool("Grep")] }),
            subagent({
              id: "b",
              items: [tool("Bash", { command: "git push origin HEAD" })],
            }),
          ]),
        ]}
      />,
    );
    expect(spinners()).toHaveLength(1);
    fireEvent.click(screen.getByTestId("composer-strip-toggle"));
    expect(spinners()).toHaveLength(2);
  });
});

describe("ComposerStrip — monitoring", () => {
  it("stops, parks on Stopping…, and releases when the status leaves monitoring", () => {
    const onStop = vi.fn(() => new Promise<void>(() => {}));
    const { rerender } = render(<Harness monitoring onStop={onStop} />);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(onStop).toHaveBeenCalledTimes(1);
    const pending = screen.getByRole("button", { name: "Stopping…" });
    expect(pending).toBeDisabled();
    fireEvent.click(pending);
    expect(onStop).toHaveBeenCalledTimes(1);

    rerender(<Harness monitoring={false} onStop={onStop} />);
    expect(screen.queryByTestId("composer-strip")).toBeNull();
    rerender(<Harness monitoring onStop={onStop} />);
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
  });

  it("resets the pending state across a thread switch", () => {
    const onStop = vi.fn(() => new Promise<void>(() => {}));
    const { rerender } = render(<Harness monitoring onStop={onStop} />);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    rerender(<Harness monitoring threadId="t2" onStop={onStop} />);
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
  });

  it("still stops on a pane with no bound thread", () => {
    const onStop = vi.fn(() => Promise.resolve());
    render(<Harness monitoring threadId={null} onStop={onStop} />);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("recovers the button when the stop command fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const onStop = vi.fn(() => Promise.reject(new Error("no session")));
    render(<Harness monitoring onStop={onStop} />);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(await screen.findByRole("button", { name: "Stop" })).toBeEnabled();
    error.mockRestore();
  });
});

describe("ComposerStrip — session error", () => {
  it("is withheld while streaming and cleared once anything follows the notice", () => {
    const notice = errorNotice("Session error: server unreachable");
    const { rerender } = render(<Harness messages={[notice]} streaming />);
    expect(screen.queryByTestId("composer-strip")).toBeNull();

    rerender(<Harness messages={[notice]} streaming={false} />);
    expect(rows()[0]).toHaveAttribute("data-kind", "error");

    rerender(
      <Harness
        messages={[
          notice,
          { kind: "user_message", id: "um-2", seq: 3, text: "retry" },
        ]}
        streaming={false}
      />,
    );
    expect(screen.queryByTestId("composer-strip")).toBeNull();
  });
});

describe("ComposerStrip — goal", () => {
  function stripGoal(
    overrides: Partial<StripGoal> = {},
    status: "standing" | "interrupted" = "standing",
  ): StripGoal {
    return {
      goal: {
        text: "Migrate the importer to the streaming parser and keep the old path behind a flag",
        setAt: Date.now() - 4 * 60_000,
        sourceMessageId: "user-1",
        status,
      },
      resumePhrase: "/goal resume",
      onResume: vi.fn(),
      onEditResume: vi.fn(),
      onClear: vi.fn(),
      onCopy: vi.fn(),
      onJump: vi.fn(),
      stopped: null,
      ...overrides,
    };
  }

  const goalRow = () => screen.getByTestId("composer-strip-goal");
  const twoQueued = () =>
    queuedOccupant(queuedMessages([queuedMsg("q-1", "a"), queuedMsg("q-2", "b")]));

  it("standing: label, truncated text, age and an up chevron; no Resume", () => {
    render(<ComposerStrip occupants={[]} goal={stripGoal()} />);
    const row = goalRow();
    expect(row).toHaveAttribute("data-status", "standing");
    expect(within(row).getByText("Goal")).toBeInTheDocument();
    expect(within(row).getByText(/Migrate the importer/).className).toContain("truncate");
    expect(screen.getByTestId("composer-strip-goal-age")).toHaveTextContent("4m");
    expect(screen.getByRole("button", { name: "Show goal" })).toBeInTheDocument();
    expect(screen.queryByTestId("composer-strip-goal-resume")).toBeNull();
    expect(screen.queryByTestId("composer-strip-goal-edge")).toBeNull();
    // Resting height is one strip row.
    expect(row.firstElementChild?.className).toContain(STRIP_ROW_HEIGHT);
  });

  it("contention: the goal keeps the row, the rest count into +n, and the drill-in lists them", () => {
    render(<ComposerStrip goal={stripGoal()} occupants={[twoQueued()]} />);
    expect(screen.getByTestId("composer-strip")).toHaveAttribute("data-lead", "goal");
    expect(rows()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Show goal" })).toBeNull();
    fireEvent.click(screen.getByTestId("composer-strip-goal-more"));
    expect(screen.getByTestId("composer-strip-goal-details")).toBeInTheDocument();
    expect(rows()).toHaveLength(0);
    const others = screen.getByTestId("composer-strip-goal-others");
    expect(others).toHaveTextContent("2 messages queued");
    fireEvent.click(others);
    expect(rows()).toHaveLength(2);
  });

  it("never counts a heading row (delegation's Stop all) into +n", () => {
    const item = (id: string): StripRow => ({ id, mark: { kind: "queued" }, label: id });
    const header: StripRow = { ...item("delegation:all"), countsAsItem: false };
    const delegation: StripOccupant = {
      kind: "delegation",
      summary: header,
      rows: [header, item("delegation:a"), item("delegation:b")],
    };
    render(<ComposerStrip goal={stripGoal()} occupants={[delegation]} />);
    expect(screen.getByTestId("composer-strip-goal-more")).toHaveTextContent("+2");
  });

  it("interrupted: said in words, Resume and the overflow; never folded under another occupant", () => {
    const onResume = vi.fn();
    render(
      <ComposerStrip
        goal={stripGoal({ onResume }, "interrupted")}
        occupants={[sessionErrorOccupant([errorNotice("Session error: gone")], false)]}
      />,
    );
    expect(within(goalRow()).getByText("Goal interrupted")).toBeInTheDocument();
    // Said in words and the needs-you ink, not with a tint or an edge.
    expect(within(goalRow()).getByText("Goal interrupted")).toHaveClass("text-needs-you");
    expect(screen.queryByTestId("composer-strip-goal-tint")).toBeNull();
    expect(screen.queryByTestId("composer-strip-goal-edge")).toBeNull();
    expect(screen.queryByTestId("composer-strip-sweep")).toBeNull();
    expect(screen.queryByTestId("composer-strip-goal-age")).toBeNull();
    expect(screen.getByTestId("composer-strip-goal-menu")).toBeInTheDocument();
    expect(screen.getByTestId("composer-strip-goal-more")).toHaveTextContent("+1");
    expect(rows()).toHaveLength(0);
    fireEvent.click(screen.getByTestId("composer-strip-goal-resume"));
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it("standing opened: set-time meta, Copy / Clear / Hide, then the text and Jump", () => {
    const goal = stripGoal();
    render(<ComposerStrip occupants={[]} goal={goal} />);
    fireEvent.click(screen.getByTestId("composer-strip-goal-toggle"));
    expect(screen.getByTestId("composer-strip-goal-meta").textContent).toMatch(
      /^set \d{2}:\d{2} · 4m ago$/,
    );
    const details = screen.getByTestId("composer-strip-goal-details");
    expect(details.className).toContain("pl-8");
    expect(details).toHaveTextContent(goal.goal.text);
    expect(screen.queryByTestId("composer-strip-goal-sends")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Jump to message" }));
    expect(goal.onJump).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(goal.onCopy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(goal.onClear).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByTestId("composer-strip-goal-details")).toBeNull();
  });

  it("interrupted opened: where it stopped and the literal text Resume will send", () => {
    const onJumpToLast = vi.fn();
    const goal = stripGoal(
      {
        stopped: {
          at: Date.now() - 3 * 3_600_000,
          after: "Pinned the renderer scale factor",
          onJump: onJumpToLast,
        },
      },
      "interrupted",
    );
    render(<ComposerStrip occupants={[]} goal={goal} />);
    fireEvent.click(screen.getByTestId("composer-strip-goal-toggle"));
    expect(screen.getByTestId("composer-strip-goal-meta").textContent).toMatch(
      /^stopped \d{2}:\d{2} · idle 3h$/,
    );
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
    const details = screen.getByTestId("composer-strip-goal-details");
    expect(details).toHaveTextContent('stopped after "Pinned the renderer scale factor"');

    const sends = screen.getByTestId("composer-strip-goal-sends");
    expect(sends).toHaveTextContent("/goal resume");
    fireEvent.click(within(sends).getByRole("button", { name: "edit before sending" }));
    expect(goal.onEditResume).toHaveBeenCalledTimes(1);
    expect(goal.onResume).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Jump to last activity" }));
    expect(onJumpToLast).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("composer-strip-goal-details")).toBeNull();
  });

  it("the overflow holds Copy goal text, Jump to message and Clear goal", async () => {
    const goal = stripGoal({}, "interrupted");
    render(<ComposerStrip occupants={[]} goal={goal} />);
    const trigger = screen.getByTestId("composer-strip-goal-menu");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Copy goal text",
      "Jump to message",
      "Clear goal",
    ]);
    fireEvent.click(items[2]!);
    expect(goal.onClear).toHaveBeenCalledTimes(1);
  });

  it("never shows a turn count, cap, percentage or verdict", () => {
    for (const status of ["standing", "interrupted"] as const) {
      const { unmount } = render(
        <ComposerStrip occupants={[twoQueued()]} goal={stripGoal({}, status)} />,
      );
      fireEvent.click(screen.getByTestId("composer-strip-goal-toggle"));
      const text = screen.getByTestId("composer-strip").textContent ?? "";
      expect(text).not.toMatch(/\d+\s*\/\s*\d+|%|turn \d|pass|fail|complete/i);
      unmount();
    }
  });
});

describe("ComposerStrip — usage limit", () => {
  const MIN = 60_000;

  function limit(overrides: Partial<UsageLimitState> = {}): UsageLimitState {
    return {
      provider: "claude",
      resetsAtMs: null,
      autoResumeAtMs: null,
      window: "five_hour",
      at: Date.now(),
      ...overrides,
    };
  }

  function UsageHarness({
    usageLimit,
    streaming = false,
    onResume = () => Promise.resolve(),
    onCancel = () => Promise.resolve(),
    goal = null,
  }: {
    usageLimit: UsageLimitState | null;
    streaming?: boolean;
    onResume?: () => Promise<void>;
    onCancel?: () => Promise<void>;
    goal?: StripGoal | null;
  }) {
    const usage = useUsageLimitOccupant({
      usageLimit,
      threadId: "t1",
      streaming,
      onResume,
      onCancel,
    });
    return <ComposerStrip goal={goal} occupants={[usage]} />;
  }

  const usageRow = () =>
    document.querySelector<HTMLElement>('[data-kind="usage"]')!;

  it("armed: counts down to the automatic resume with Cancel and Try now", () => {
    // Pin the clock to midday: 72 minutes after a late-evening "now" crosses
    // midnight, and the resume time then reads "Wed 00:52" instead of "00:52".
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 14, 12, 0, 0));
    const at = Date.now() + 72 * MIN;
    render(<UsageHarness usageLimit={limit({ resetsAtMs: at - MIN, autoResumeAtMs: at })} />);
    expect(screen.getByTestId("composer-strip")).toHaveAttribute("data-lead", "usage");
    const row = usageRow();
    expect(within(row).getByText("Usage limit")).toBeInTheDocument();
    expect(screen.getByTestId("composer-strip-usage-countdown")).toHaveTextContent(
      "resuming automatically in 1h 12m",
    );
    expect(within(row).getByText(/^at \d\d:\d\d$/)).toBeInTheDocument();
    expect(screen.getByTestId("composer-strip-usage-cancel")).toBeInTheDocument();
    expect(screen.getByTestId("composer-strip-usage-try-now")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-strip-usage-resume")).toBeNull();
  });

  it("armed and due: Resuming… with no buttons, then Resume after the grace", () => {
    vi.useFakeTimers();
    const at = Date.now() - 10_000;
    render(<UsageHarness usageLimit={limit({ autoResumeAtMs: at })} />);
    expect(within(usageRow()).getByText("Resuming…")).toBeInTheDocument();
    expect(within(usageRow()).queryAllByRole("button")).toHaveLength(0);
    act(() => {
      vi.advanceTimersByTime(2 * MIN);
    });
    expect(within(usageRow()).getByText("Usage limit has reset")).toBeInTheDocument();
    expect(screen.getByTestId("composer-strip-usage-resume")).toBeInTheDocument();
  });

  it("not armed with a future reset: counts down to it with Try now only", () => {
    render(<UsageHarness usageLimit={limit({ resetsAtMs: Date.now() + 30 * MIN })} />);
    expect(screen.getByTestId("composer-strip-usage-countdown")).toHaveTextContent(
      "resets in 30m",
    );
    expect(screen.queryByTestId("composer-strip-usage-cancel")).toBeNull();
    expect(screen.getByTestId("composer-strip-usage-try-now")).toBeInTheDocument();
  });

  it("reset passed or unknown: a solid Resume", () => {
    const { unmount } = render(
      <UsageHarness usageLimit={limit({ resetsAtMs: Date.now() - MIN })} />,
    );
    expect(within(usageRow()).getByText("Usage limit has reset")).toBeInTheDocument();
    expect(within(usageRow()).getByText("5-hour limit")).toBeInTheDocument();
    expect(screen.getByTestId("composer-strip-usage-resume").className).toContain(
      "bg-foreground",
    );
    unmount();
    render(<UsageHarness usageLimit={limit({ window: null })} />);
    expect(within(usageRow()).getByText("Usage limit reached")).toBeInTheDocument();
    expect(screen.getByTestId("composer-strip-usage-explanation")).toHaveTextContent(
      "No reset time was reported. The agent won’t continue on its own.",
    );
    expect(screen.getByTestId("composer-strip-usage-resume")).toBeEnabled();
  });

  it("stands down while a turn is running and when there is no limit", () => {
    const { rerender } = render(
      <UsageHarness usageLimit={limit()} streaming />,
    );
    expect(screen.queryByTestId("composer-strip")).toBeNull();
    rerender(<UsageHarness usageLimit={null} />);
    expect(screen.queryByTestId("composer-strip")).toBeNull();
  });

  it("explains a manual-only wait below the countdown without hiding its action", () => {
    render(<UsageHarness usageLimit={limit({
      resetsAtMs: Date.now() + 30 * MIN,
      autoResumeBlockedReason: "attempts_exhausted",
    })} />);
    expect(screen.getByTestId("composer-strip-usage-explanation")).toHaveTextContent(
      "Two automatic resumes were already used. The agent won’t continue on its own.",
    );
    expect(screen.getByTestId("composer-strip-usage-countdown")).toHaveTextContent("resets in");
    expect(screen.getByTestId("composer-strip-usage-try-now")).toBeEnabled();
  });

  it("a manual resume stays Resuming… through the disarm that precedes its dispatch", async () => {
    const settle: Array<() => void> = [];
    const onResume = vi.fn(
      () => new Promise<void>((resolve) => settle.push(resolve)),
    );
    const armed = limit({
      resetsAtMs: Date.now() + 20 * MIN,
      autoResumeAtMs: Date.now() + 21 * MIN,
    });
    const { rerender } = render(<UsageHarness usageLimit={armed} onResume={onResume} />);
    fireEvent.click(screen.getByTestId("composer-strip-usage-try-now"));
    await waitFor(() => expect(onResume).toHaveBeenCalledTimes(1));

    // The backend clears the schedule before dispatching: same limit, disarmed.
    rerender(
      <UsageHarness
        usageLimit={{ ...armed, autoResumeAtMs: null, autoResumeBlockedReason: "cancelled" }}
        onResume={onResume}
      />,
    );
    const tryNow = screen.getByTestId("composer-strip-usage-try-now");
    expect(tryNow).toHaveTextContent("Resuming…");
    expect(tryNow).toBeDisabled();
    expect(screen.queryByTestId("composer-strip-usage-explanation")).toBeNull();
    expect(usageRow()).not.toHaveTextContent(/cancelled/i);
    fireEvent.click(tryNow);
    expect(onResume).toHaveBeenCalledTimes(1);

    // A newer limit supersedes the click…
    const newer = limit({ at: armed.at + 1 });
    rerender(<UsageHarness usageLimit={newer} onResume={onResume} />);
    const resume = screen.getByTestId("composer-strip-usage-resume");
    expect(resume).toHaveTextContent(/^Resume$/);
    expect(resume).toBeEnabled();
    fireEvent.click(resume);
    await waitFor(() => expect(onResume).toHaveBeenCalledTimes(2));

    // …and the older click settling does not release the newer one.
    await act(async () => settle[0]!());
    expect(screen.getByTestId("composer-strip-usage-resume")).toHaveTextContent("Resuming…");
    expect(screen.getByTestId("composer-strip-usage-resume")).toBeDisabled();
    await act(async () => settle[1]!());
    await waitFor(() =>
      expect(screen.getByTestId("composer-strip-usage-resume")).toBeEnabled(),
    );
  });

  it("a manual dispatch failure after the disarm says why nothing will happen", async () => {
    let fail: (error: Error) => void = () => {};
    const onResume = vi.fn(
      () => new Promise<void>((_, reject) => (fail = reject)),
    );
    const armed = limit({
      resetsAtMs: Date.now() + 20 * MIN,
      autoResumeAtMs: Date.now() + 21 * MIN,
    });
    vi.mocked(toast.error).mockClear();
    const { rerender } = render(<UsageHarness usageLimit={armed} onResume={onResume} />);
    fireEvent.click(screen.getByTestId("composer-strip-usage-try-now"));
    await waitFor(() => expect(onResume).toHaveBeenCalledTimes(1));
    expect(toast.error).not.toHaveBeenCalled();
    for (const reason of ["cancelled", "dispatch_failed"] as const) {
      rerender(
        <UsageHarness
          usageLimit={{ ...armed, autoResumeAtMs: null, autoResumeBlockedReason: reason }}
          onResume={onResume}
        />,
      );
    }
    expect(screen.getByTestId("composer-strip-usage-try-now")).toHaveTextContent("Resuming…");
    await act(async () => fail(new Error("provider unavailable")));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    const tryNow = screen.getByTestId("composer-strip-usage-try-now");
    expect(tryNow).toHaveTextContent("Try now");
    expect(tryNow).toBeEnabled();
    expect(screen.getByTestId("composer-strip-usage-explanation")).toHaveTextContent(
      "The resume couldn’t start. The agent won’t continue on its own.",
    );
  });

  it("buttons call their command and disable while it is in flight", async () => {
    let finish: () => void = () => {};
    const onCancel = vi.fn(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const onResume = vi.fn(() => Promise.resolve());
    render(
      <UsageHarness
        usageLimit={limit({ autoResumeAtMs: Date.now() + 20 * MIN })}
        onCancel={onCancel}
        onResume={onResume}
      />,
    );
    fireEvent.click(screen.getByTestId("composer-strip-usage-cancel"));
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("composer-strip-usage-cancel")).toBeDisabled();
    expect(screen.getByTestId("composer-strip-usage-try-now")).toBeDisabled();
    await act(async () => finish());
    await waitFor(() =>
      expect(screen.getByTestId("composer-strip-usage-try-now")).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByTestId("composer-strip-usage-try-now"));
    await waitFor(() => expect(onResume).toHaveBeenCalledTimes(1));
  });

  it("a failed command toasts and re-enables the button", async () => {
    const onResume = vi.fn(() => Promise.reject(new Error("no session")));
    render(<UsageHarness usageLimit={limit()} onResume={onResume} />);
    fireEvent.click(screen.getByTestId("composer-strip-usage-resume"));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByTestId("composer-strip-usage-resume")).not.toBeDisabled(),
    );
  });

  it("takes its own row above a goal instead of folding into +n", () => {
    const goal: StripGoal = {
      goal: {
        text: "Port the importer",
        setAt: Date.now() - MIN,
        sourceMessageId: "user-1",
        status: "standing",
      },
      resumePhrase: "/goal resume",
      onResume: vi.fn(),
      onEditResume: vi.fn(),
      onClear: vi.fn(),
      onCopy: vi.fn(),
      onJump: null,
      stopped: null,
    };
    render(<UsageHarness usageLimit={limit()} goal={goal} />);
    expect(screen.getByTestId("composer-strip")).toHaveAttribute("data-lead", "goal");
    expect(usageRow()).toBeInTheDocument();
    expect(screen.getByTestId("composer-strip-goal")).toHaveAttribute(
      "data-status",
      "standing",
    );
    expect(screen.queryByTestId("composer-strip-goal-more")).toBeNull();
    expect(screen.queryByTestId("composer-strip-goal-resume")).toBeNull();
  });
});

describe("ComposerStrip — pending approval", () => {
  function bashCall(requestId: string | null, command = "npm test"): ChatViewItem {
    return {
      kind: "tool_call",
      id: `tool-${requestId}`,
      seq: 1,
      tool_use_id: `tu-${requestId}`,
      tool_name: "Bash",
      input: { command },
      status: "running",
      result_content: null,
      approval_request_id: requestId,
    };
  }
  function request(
    requestId: string,
    overrides: Partial<PermissionRequestItem> = {},
  ): PermissionRequestItem {
    return {
      kind: "permission_request",
      id: `req-item-${requestId}`,
      seq: 2,
      request_id: requestId,
      turn_id: "t1",
      request_kind: "command",
      payload: {},
      tool_use_id: `tu-${requestId}`,
      resolution: { state: "pending" },
      ...overrides,
    };
  }
  const handlers = () => ({ onRespond: vi.fn(), onJump: vi.fn() });

  it("leads the strip ahead of everything else and answers from the row", () => {
    const h = handlers();
    const messages = [bashCall("r1"), request("r1"), errorNotice("Session error: x")];
    render(
      <ComposerStrip
        occupants={[
          sessionErrorOccupant(messages, false),
          approvalOccupant(messages, h),
        ]}
      />,
    );
    const lead = rows()[0];
    expect(lead).toHaveAttribute("data-kind", "approval");
    expect(within(lead).getByText("Needs approval")).toBeInTheDocument();
    expect(within(lead).getByText("Bash · npm test")).toBeInTheDocument();
    // Waiting on a human is not running work.
    expect(spinners()).toHaveLength(0);

    fireEvent.click(screen.getByTestId("composer-strip-approval-allow"));
    expect(h.onRespond).toHaveBeenCalledWith("r1", { decision: "allow" });
    fireEvent.click(screen.getByTestId("composer-strip-approval-deny"));
    expect(h.onRespond).toHaveBeenLastCalledWith("r1", {
      decision: "deny",
      message: "User denied",
    });
  });

  it("takes a phone user to the full tool request before offering a decision", () => {
    const onJump = vi.fn();
    const approval = approvalOccupant([bashCall("r1"), request("r1")], { onJump });
    render(<ComposerStrip occupants={[approval]} />);
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(onJump).toHaveBeenCalledWith("tool-r1");
  });

  it("sends a plan or a workflow to its card instead of answering blind", () => {
    const h = handlers();
    const occupant = approvalOccupant([request("p1", { request_kind: "plan" })], h);
    render(<ComposerStrip occupants={[occupant]} />);
    expect(screen.queryByTestId("composer-strip-approval-allow")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(h.onJump).toHaveBeenCalledWith("req-item-p1");
  });

  it("sends a workflow gate to its card", () => {
    const h = handlers();
    const workflow: WorkflowRunItem = {
      kind: "workflow_run",
      id: "wf-item-1",
      seq: 3,
      workflowId: "wf-1",
      status: "running",
      name: "deploy",
      description: null,
      script: null,
      plannedPhases: [],
      phases: [],
      resultText: null,
      totalTokens: null,
      agentCount: null,
      startedAt: 0,
      durationMs: null,
      approvalRequestId: "w1",
    };
    const occupant = approvalOccupant([request("w1"), workflow], h);
    render(<ComposerStrip occupants={[occupant]} />);
    expect(screen.getByText("Workflow · deploy")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-strip-approval-allow")).toBeNull();
    expect(screen.queryByTestId("composer-strip-approval-deny")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(h.onJump).toHaveBeenCalledWith("wf-item-1");
  });

  it("ignores AskUserQuestion prompts and settled requests", () => {
    expect(
      approvalOccupant(
        [
          request("q1", { request_kind: "user-input" }),
          request("r2", {
            resolution: { state: "responding", decision: { decision: "allow" } },
          }),
        ],
        handlers(),
      ),
    ).toBeNull();
  });

  it("takes its own row above a goal", () => {
    const messages = [bashCall("r1"), request("r1")];
    const goal: StripGoal = {
      goal: {
        text: "Port the importer",
        setAt: Date.now(),
        sourceMessageId: "user-1",
        status: "standing",
      },
      resumePhrase: "/goal resume",
      onResume: vi.fn(),
      onEditResume: vi.fn(),
      onClear: vi.fn(),
      onCopy: vi.fn(),
      onJump: null,
      stopped: null,
    };
    render(
      <ComposerStrip goal={goal} occupants={[approvalOccupant(messages, handlers())]} />,
    );
    expect(rows()[0]).toHaveAttribute("data-kind", "approval");
    expect(screen.queryByTestId("composer-strip-goal-more")).toBeNull();
  });
});

describe("ComposerStrip — remote tasks", () => {
  const idle = {
    error: null,
    subscriptionError: null,
    loading: false,
    subscriptionHealth: "connected" as const,
  };

  it("is absent while the remote task list is healthy", () => {
    expect(remoteTasksOccupant(idle, vi.fn())).toBeNull();
  });

  it("shows a failed read as an announced error row with a Retry chip", () => {
    const onRetry = vi.fn();
    const message = "Cannot reach build-box over SSH: connection refused after 3 attempts";
    render(
      <ComposerStrip
        occupants={[remoteTasksOccupant({ ...idle, error: message }, onRetry)]}
      />,
    );
    const row = rows()[0];
    expect(row).toHaveAttribute("data-kind", "error");
    const status = within(row).getByRole("status");
    expect(within(status).getByText("Remote tasks unavailable")).toBeInTheDocument();
    const detail = within(status).getByText(message);
    expect(detail.className).toContain("truncate");
    expect(detail).toHaveAttribute("title", message);
    const retry = within(row).getByRole("button", { name: "Retry remote task updates" });
    expect(retry).toHaveTextContent("Retry");
    fireEvent.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("names a paused subscription first and disables Retry while it reconnects", () => {
    const occupant = remoteTasksOccupant(
      {
        ...idle,
        error: "list failed",
        subscriptionError: "Task listener offline",
        subscriptionHealth: "connecting",
      },
      vi.fn(),
    );
    render(<ComposerStrip occupants={[occupant]} />);
    expect(screen.getByText("Remote task updates paused")).toBeInTheDocument();
    expect(screen.getByText("Task listener offline")).toBeInTheDocument();
    expect(screen.queryByText("list failed")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Retry remote task updates" }),
    ).toBeDisabled();
  });

  it("disables Retry while the list is loading", () => {
    render(
      <ComposerStrip
        occupants={[remoteTasksOccupant({ ...idle, error: "x", loading: true }, vi.fn())]}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Retry remote task updates" }),
    ).toBeDisabled();
  });

  it("names itself, not a session error, in a goal's drill-in", () => {
    render(
      <ComposerStrip
        goal={{
          goal: { text: "Ship it", setAt: Date.now(), sourceMessageId: "user-1", status: "standing" },
          resumePhrase: "/goal resume",
          onResume: vi.fn(),
          onEditResume: vi.fn(),
          onClear: vi.fn(),
          onCopy: vi.fn(),
        }}
        occupants={[remoteTasksOccupant({ ...idle, error: "offline" }, vi.fn())]}
      />,
    );
    fireEvent.click(screen.getByTestId("composer-strip-goal-more"));
    expect(screen.getByTestId("composer-strip-goal-others")).toHaveTextContent(
      "remote tasks unavailable",
    );
  });
});

describe("ComposerStrip — tasks", () => {
  const summary = { completed: 2, total: 5, running: false, current: "Write the migration" };

  it("gives the plan its own row: current step, count and one segment per step", () => {
    const onToggle = vi.fn();
    render(<ComposerStrip occupants={[]} tasks={{ summary, open: false, onToggle }} />);
    const row = screen.getByTestId("composer-strip-tasks");
    expect(row).toHaveTextContent("Tasks");
    expect(row).toHaveTextContent("Write the migration");
    expect(row).toHaveTextContent("2/5");
    expect(row).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(row);
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("stays above the occupants instead of folding into their +n", () => {
    render(
      <ComposerStrip
        occupants={[]}
        queue={<div data-testid="queue-section" />}
        tasks={{ summary, open: true, onToggle: vi.fn() }}
      />,
    );
    const row = screen.getByTestId("composer-strip-tasks");
    expect(row).toHaveAttribute("aria-pressed", "true");
    expect(
      row.compareDocumentPosition(screen.getByTestId("queue-section")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});
