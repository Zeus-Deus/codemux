/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

import type {
  ChatViewItem,
  ReasoningItem,
  SubagentView as SubagentViewModel,
  ToolCallItem,
} from "@/lib/agent-chat/types";

import { SubagentView, ThreadSubagentView } from "./SubagentView";
import type { TranscriptSlot } from "./transcript-slots";

vi.mock("@legendapp/list/react", () => ({
  LegendList: (props: {
    ListHeaderComponent?: ReactElement;
    ListFooterComponent?: ReactElement;
    data: TranscriptSlot[];
    renderItem: (row: { item: TranscriptSlot }) => ReactElement;
  }) => (
    <>
      {props.ListHeaderComponent}
      {props.data.map((item) => (
        <div key={item.key}>{props.renderItem({ item })}</div>
      ))}
      {props.ListFooterComponent}
    </>
  ),
}));

afterEach(cleanup);

function reasoning(overrides: Partial<ReasoningItem> = {}): ReasoningItem {
  return {
    kind: "reasoning",
    id: "r-1",
    seq: 1,
    turn_id: "t1",
    text: "Checking whether the fixture still lines up.",
    streaming: false,
    ...overrides,
  };
}

function runningTool(): ToolCallItem {
  return {
    kind: "tool_call",
    id: "tc-1",
    seq: 1,
    tool_use_id: "tu-1",
    tool_name: "Bash",
    input: { command: "npm test" },
    status: "running",
    result_content: null,
    approval_request_id: null,
    started_at: Date.now(),
  };
}

function subagent(
  overrides: Partial<SubagentViewModel> = {},
): SubagentViewModel {
  return {
    id: "s1",
    name: "explorer",
    status: "running",
    items: [],
    toneIndex: 0,
    ...overrides,
  };
}

describe("SubagentView", () => {
  it("shows status and usage and navigates to linked children and their parent", () => {
    const parent = subagent({
      status: "completed", agentType: "review", totalTokens: 18800,
      costUsd: 0.05, toolUseCount: 2, durationMs: 4800,
    });
    const child = subagent({ id: "child", parentSubagentId: "s1", name: "Build check", totalTokens: 1200 });
    const messages: ChatViewItem[] = [
      { kind: "subagent_run", id: "spawn", seq: 0, turn_id: "turn", subagents: [parent, child] },
    ];
    const open = vi.fn();
    const back = vi.fn();
    const { rerender } = render(
      <ThreadSubagentView messages={messages} subagentId="s1" onOpenChild={open} onOpenParent={back} />,
    );
    const header = within(screen.getByTestId("subagent-breadcrumb"));
    expect(header.getByText("18.8K tokens")).toBeInTheDocument();
    expect(header.getByText("$0.05")).toBeInTheDocument();
    expect(header.getByText("2 tools")).toBeInTheDocument();
    const row = screen.getByRole("button", { name: /Build check/ });
    fireEvent(row, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(open).toHaveBeenCalledWith("child", true);
    rerender(<ThreadSubagentView messages={messages} subagentId="child" onOpenChild={open} onOpenParent={back} />);
    fireEvent.click(screen.getByRole("button", { name: "Open parent" }));
    expect(back).toHaveBeenCalledWith("s1", "child");
  });

  it("shows one spinner on the live tail while a lone thought streams", () => {
    const { container } = render(
      <SubagentView
        subagent={subagent({ items: [reasoning({ streaming: true })] })}
      />,
    );
    expect(container.querySelectorAll('[data-slot="spinner"]')).toHaveLength(1);
    expect(screen.getByText("Thinking…")).toBeInTheDocument();
  });

  it("shows no spinner once the subagent has settled", () => {
    const { container } = render(
      <SubagentView
        subagent={subagent({
          status: "completed",
          items: [reasoning({ duration_ms: 4000 })],
        })}
      />,
    );
    expect(container.querySelector('[data-slot="spinner"]')).toBeNull();
    expect(screen.getByText("Thought for 4s")).toBeInTheDocument();
  });

  it("keeps the running step's line free of a ticking clock", () => {
    render(<SubagentView subagent={subagent({ items: [runningTool()] })} />);
    expect(screen.queryByTestId("step-elapsed")).toBeNull();
  });

  it("does not tick a step left running by a settled subagent", () => {
    render(
      <SubagentView
        subagent={subagent({ status: "failed", items: [runningTool()] })}
      />,
    );
    expect(screen.queryByTestId("step-elapsed")).toBeNull();
  });
});
