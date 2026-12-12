/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  AsyncQuestionPanel,
  AsyncQuestionRecord,
  AsyncQuestionThreadContext,
} from "./AsyncQuestionPanel";
import type { AsyncQuestionItem } from "@/lib/agent-chat/types";
import { agentChatAnswerQuestion } from "@/tauri/commands";
vi.mock("@/tauri/commands", () => ({ agentChatAnswerQuestion: vi.fn() }));
const { threads } = vi.hoisted(() => ({
  threads: {} as Record<string, { mode: string; permissionMode: string }>,
}));
vi.mock("@/stores/agent-chat-store", () => ({
  useAgentChatStore: { getState: () => ({ applyEvent: vi.fn(), threads }) },
}));
const item = (id = "q1"): AsyncQuestionItem => ({
  kind: "async_question",
  id,
  seq: 1,
  question: {
    id,
    target: "native",
    source_item_id: id,
    source_turn_id: "turn",
    text: "",
    questions: [{ title: "Which storage?", options: ["SQLite", "PostgreSQL"] }],
  },
  resolution: { status: "pending" },
});
afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.mocked(agentChatAnswerQuestion).mockResolvedValue({
    status: "answered",
    submission_id: "sent",
    answers: ["SQLite"],
    delivery: { kind: "inflight", turn_id: "turn" },
  });
});

describe("async question panel", () => {
  it("shows continuing work without submitting any suggested option", () => {
    render(<AsyncQuestionPanel threadId="thread" items={[item()]} working />);
    expect(screen.getByText("Work is continuing")).toBeInTheDocument();
    expect(agentChatAnswerQuestion).not.toHaveBeenCalled();
  });
  it("submits the real answer through the dedicated command", async () => {
    render(<AsyncQuestionPanel threadId="thread" items={[item()]} working />);
    fireEvent.click(screen.getByText("SQLite"));
    fireEvent.submit(screen.getByText("SQLite").closest("form")!);
    await waitFor(() =>
      expect(agentChatAnswerQuestion).toHaveBeenCalledWith(
        "thread",
        "q1",
        expect.objectContaining({
          action: "answer",
          answers: ["SQLite"],
          submission_id: expect.any(String),
        }),
      ),
    );
  });
  it("answers in the composer's mode, so a Plan answer starts a Plan turn", async () => {
    threads.thread = { mode: "plan", permissionMode: "danger-full-access" };
    render(<AsyncQuestionPanel threadId="thread" items={[item()]} working />);
    fireEvent.click(screen.getByText("SQLite"));
    fireEvent.submit(screen.getByText("SQLite").closest("form")!);
    await waitFor(() =>
      expect(agentChatAnswerQuestion).toHaveBeenCalledWith(
        "thread",
        "q1",
        expect.objectContaining({ permission_mode_override: "plan" }),
      ),
    );
    delete threads.thread;
  });
  it("keeps an answer given in Ask mode read-only", async () => {
    threads.thread = { mode: "ask", permissionMode: "danger-full-access" };
    render(<AsyncQuestionPanel threadId="thread" items={[item()]} working />);
    fireEvent.click(screen.getByText("SQLite"));
    fireEvent.submit(screen.getByText("SQLite").closest("form")!);
    await waitFor(() =>
      expect(agentChatAnswerQuestion).toHaveBeenCalledWith(
        "thread",
        "q1",
        expect.objectContaining({ permission_mode_override: "ask" }),
      ),
    );
    delete threads.thread;
  });
  it("retains typed drafts across remounts and does not steal focus", () => {
    const input = document.createElement("textarea");
    document.body.append(input);
    input.focus();
    const view = render(
      <AsyncQuestionPanel threadId="thread" items={[item()]} working />,
    );
    expect(document.activeElement).toBe(input);
    fireEvent.change(screen.getByPlaceholderText("Something else…"), {
      target: { value: "Use an in-memory store" },
    });
    view.unmount();
    render(<AsyncQuestionPanel threadId="thread" items={[item()]} working />);
    expect(screen.getByPlaceholderText("Something else…")).toHaveValue(
      "Use an in-memory store",
    );
    input.remove();
  });
  it("eases in when a question first arrives, not when the pane remounts", () => {
    // The panel is mounted before any question exists; the entry belongs to
    // the moment the question shows up.
    const view = render(
      <AsyncQuestionPanel threadId="thread" items={[]} working />,
    );
    view.rerender(
      <AsyncQuestionPanel threadId="thread" items={[item("q-ease")]} working />,
    );
    expect(screen.getByRole("region", { name: "Agent questions" })).toHaveClass(
      "animate-in",
    );
    view.unmount();

    // Switching tabs away and back remounts the pane for the same question.
    render(
      <AsyncQuestionPanel threadId="thread" items={[item("q-ease")]} working />,
    );
    expect(
      screen.getByRole("region", { name: "Agent questions" }),
    ).not.toHaveClass("animate-in");
  });
  it("focuses the linked question after it loads and keeps it selected after consuming the link", () => {
    const second = item("q2");
    second.question.questions[0].title = "Which theme?";
    const focusRequest = {
      threadId: "thread",
      messageId: null,
      turnId: null,
      pendingInput: { id: "q2", kind: "question" as const },
      nonce: 42,
    };
    const onFocusHandled = vi.fn();
    const view = render(<AsyncQuestionPanel threadId="thread" items={[item()]} working hydrating
      focusRequest={focusRequest} onFocusHandled={onFocusHandled} />);
    expect(onFocusHandled).not.toHaveBeenCalled();
    view.rerender(<AsyncQuestionPanel threadId="thread" items={[item(), second]} working
      focusRequest={focusRequest} onFocusHandled={onFocusHandled} />);
    expect(screen.getByText("Which theme?")).toBeVisible();
    expect(screen.getByRole("region", { name: "Agent questions" })).toHaveFocus();
    expect(onFocusHandled).toHaveBeenCalledWith(42);
    view.rerender(<AsyncQuestionPanel threadId="thread" items={[item(), second]} working />);
    expect(screen.getByText("Which theme?")).toBeVisible();
  });
  it("consumes a stale focus link after loading and keeps question navigation working", () => {
    const first = item("q1");
    const second = item("q2");
    second.question.questions[0].title = "Which theme?";
    const dismissed: AsyncQuestionItem = { ...item("q3"), resolution: { status: "dismissed" } };
    const focusRequest = {
      threadId: "thread",
      messageId: null,
      turnId: null,
      pendingInput: { id: "q3", kind: "question" as const },
      nonce: 43,
    };
    const onFocusHandled = vi.fn();
    const view = render(<AsyncQuestionPanel threadId="thread" items={[]} working hydrating
      focusRequest={focusRequest} onFocusHandled={onFocusHandled} />);
    expect(onFocusHandled).not.toHaveBeenCalled();
    view.rerender(<AsyncQuestionPanel threadId="thread" items={[first, second, dismissed]} working
      focusRequest={focusRequest} onFocusHandled={onFocusHandled} />);
    expect(onFocusHandled).toHaveBeenCalledWith(43);

    fireEvent.click(screen.getByLabelText("Next question set"));
    expect(screen.getByText("Which theme?")).toBeVisible();
    fireEvent.click(screen.getByLabelText("Previous question set"));
    expect(screen.getByText("Which storage?")).toBeVisible();
  });
  it("supports free-text-only questions and leaves the normal composer keyboard alone", () => {
    const q = item();
    q.question.questions[0].options = [];
    render(<AsyncQuestionPanel threadId="thread" items={[q]} working />);
    expect(screen.getByPlaceholderText("Your answer…")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Enter" });
    expect(agentChatAnswerQuestion).not.toHaveBeenCalled();
  });
  it("navigates multiple pending sets without overwriting them", () => {
    const second = item("q2");
    second.question.questions[0].title = "Which theme?";
    render(
      <AsyncQuestionPanel threadId="thread" items={[item(), second]} working />,
    );
    expect(screen.getByText("2 questions pending")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Next question set"));
    expect(screen.getByText("Which theme?")).toBeInTheDocument();
  });
  it("requires an explicit resend when delivery is unknown", () => {
    const q = item();
    q.resolution = {
      status: "unknown",
      submission_id: "old",
      answers: ["SQLite"],
      message: "Connection lost",
    };
    render(
      <AsyncQuestionPanel threadId="thread" items={[q]} working={false} />,
    );
    expect(
      screen.getByText("Sending again may duplicate your answer."),
    ).toBeInTheDocument();
    expect(agentChatAnswerQuestion).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Check delivery"));
    expect(agentChatAnswerQuestion).toHaveBeenCalledWith("thread", "q1", {
      action: "reconcile",
    });
  });
  it("labels questions neutrally instead of calling every one a clarification", () => {
    render(<AsyncQuestionPanel threadId="thread" items={[item()]} working />);
    expect(screen.getByText("Question")).toBeInTheDocument();
    expect(screen.queryByText("Clarification")).toBeNull();
  });
  it("leaves nothing above the composer once every question is dismissed", () => {
    const q = item();
    q.resolution = { status: "dismissed" };
    const { container } = render(
      <AsyncQuestionPanel threadId="thread" items={[q]} working />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe("async question transcript record", () => {
  const dismissed = () => {
    const q = item();
    q.resolution = { status: "dismissed" };
    return q;
  };
  it("reopens a dismissed question from the transcript", async () => {
    vi.mocked(agentChatAnswerQuestion).mockResolvedValue({ status: "pending" });
    render(
      <AsyncQuestionThreadContext.Provider value="thread">
        <AsyncQuestionRecord item={dismissed()} />
      </AsyncQuestionThreadContext.Provider>,
    );
    expect(screen.getByText("Which storage?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() =>
      expect(agentChatAnswerQuestion).toHaveBeenCalledWith("thread", "q1", {
        action: "reopen",
      }),
    );
  });
  it("offers no Reopen in a read-only transcript", () => {
    render(<AsyncQuestionRecord item={dismissed()} />);
    expect(screen.getByText("Dismissed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reopen" })).toBeNull();
  });
});
