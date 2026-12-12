/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";

import type { PermissionRequestItem } from "@/lib/agent-chat/types";

import { ComposerPendingInputPanel } from "./ComposerPendingInputPanel";

afterEach(() => cleanup());

/**
 * The Questionnaire primitive mounts *every* question at once and hides
 * the inactive ones (`hidden` + `inert`), so "is Q2 in the document" no
 * longer proves navigation happened. Read the active page off the one
 * un-hidden fieldset instead.
 */
function activeQuestion(container: HTMLElement): string | null {
  const active = container.querySelector(
    "[data-slot=questionnaire-item][data-active]:not([hidden])",
  );
  return active?.querySelector("legend")?.textContent ?? null;
}

function makeAskItem(
  overrides: Partial<PermissionRequestItem> = {},
): PermissionRequestItem {
  return {
    kind: "permission_request",
    id: "req-ask-1",
    seq: 0,
    request_id: "req-ask-1",
    turn_id: "turn-1",
    request_kind: "user-input",
    payload: {
      questions: [
        {
          header: "Framework",
          question: "Which framework should we use?",
          multiSelect: false,
          options: [
            { label: "React", description: "Most popular" },
            { label: "Vue", description: "Simpler" },
            { label: "Svelte", description: "Compiler-based" },
          ],
        },
      ],
    },
    tool_use_id: "tu-ask-1",
    resolution: { state: "pending" },
    ...overrides,
  };
}

/** Two single-select questions, one option each. */
const TWO_QUESTIONS = {
  questions: [
    { header: "A", question: "Q1?", multiSelect: false, options: [{ label: "A1", description: "" }] },
    { header: "B", question: "Q2?", multiSelect: false, options: [{ label: "B1", description: "" }] },
  ],
};

describe("ComposerPendingInputPanel", () => {
  it("keeps a phone's page and answers across dismissal and only sends on explicit submit", () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
    try {
      const onSubmit = vi.fn();
      const onSkip = vi.fn();
      const item = makeAskItem({ payload: TWO_QUESTIONS });
      render(<ComposerPendingInputPanel item={item} onSubmit={onSubmit} onSkip={onSkip} />);
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /Q1/ }));
      fireEvent.click(screen.getByText("A1"));
      fireEvent.click(screen.getByRole("button", { name: "Next" }));
      const field = screen.getByTestId("aq-other-1");
      field.focus();
      fireEvent.change(field, { target: { value: "A custom answer" } });
      fireEvent.keyDown(field, { key: "Enter" });
      expect(field).not.toHaveFocus();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.keyDown(document.body, { key: "Enter" });
      expect(onSubmit).not.toHaveBeenCalled();
      expect(onSkip).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: /Q2/ }));
      expect(screen.getByTestId("aq-other-1")).toHaveValue("A custom answer");
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      expect(onSubmit).toHaveBeenCalledWith({
        questions: TWO_QUESTIONS.questions,
        answers: { "Q1?": "A1", "Q2?": "A custom answer" },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("eases in when a request first shows, not when the panel remounts", () => {
    const item = makeAskItem({ id: "req-ease-once", request_id: "req-ease-once" });
    const first = render(<ComposerPendingInputPanel item={item} onSubmit={vi.fn()} />);
    expect(screen.getByTestId("pending-input-panel")).toHaveClass("animate-in");
    first.unmount();

    // Switching tabs away and back remounts the panel for the same request.
    render(<ComposerPendingInputPanel item={item} onSubmit={vi.fn()} />);
    expect(screen.getByTestId("pending-input-panel")).not.toHaveClass("animate-in");
  });

  it("renders header, question, options and free-text row; submits an SDK-shaped answer keyed by question text once picked", () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const item = makeAskItem();
    render(<ComposerPendingInputPanel item={item} onSubmit={onSubmit} />);
    expect(screen.getByText("Framework")).toBeInTheDocument();
    expect(screen.getByText("Which framework should we use?")).toBeInTheDocument();
    for (const label of ["React", "Vue", "Svelte"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    // Always-visible free-text row.
    expect(screen.getByPlaceholderText("Something else…")).toBeInTheDocument();
    // Single question ⇒ `1 of 1` pagination pill.
    expect(screen.getByText(/1 of 1/)).toBeInTheDocument();

    // Send is disabled until a pick or free-text answer exists.
    const send = screen.getByText("Send") as HTMLButtonElement;
    expect(send).toBeDisabled();
    fireEvent.click(screen.getByText("Vue"));
    expect(send).not.toBeDisabled();
    fireEvent.click(send);
    // Echoes the original questions alongside the answers.
    expect(onSubmit).toHaveBeenCalledWith({
      questions: (item.payload as { questions: unknown }).questions,
      answers: { "Which framework should we use?": "Vue" },
    });
  });

  it("hides free text when a provider only accepts advertised choices", () => {
    render(
      <ComposerPendingInputPanel
        item={makeAskItem({
          payload: {
            questions: [
              {
                header: "Cursor",
                question: "Choose a mode",
                multiSelect: false,
                allowOther: false,
                options: [
                  { label: "Agent", description: "" },
                  { label: "Plan", description: "" },
                ],
              },
            ],
          },
        })}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.queryByPlaceholderText("Something else…")).toBeNull();
    expect(screen.getByText("Agent")).toBeInTheDocument();
  });

  it("free-text row becomes the answer value (not a synthetic 'Other' label the model can't read)", () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <ComposerPendingInputPanel
        item={makeAskItem()}
        onSubmit={onSubmit}
      />,
    );
    const free = screen.getByPlaceholderText("Something else…");
    fireEvent.change(free, { target: { value: "SolidJS" } });
    // Free-text alone enables Send; no explicit radio click needed.
    const send = screen.getByText("Send") as HTMLButtonElement;
    expect(send).not.toBeDisabled();
    fireEvent.click(send);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        answers: { "Which framework should we use?": "SolidJS" },
      }),
    );
  });

  it.each([
    { options: ["with, comma", "B"], selected: ["with, comma", "B"] },
    { options: ["A", "B", "A, B"], selected: ["A", "B"] },
  ])("keeps multiselect answers as arrays, preserving identities for $selected", ({ options, selected }) => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <ComposerPendingInputPanel
        item={makeAskItem({ payload: { questions: [{
          question: "Features?",
          multiSelect: true,
          options: options.map((label) => ({ label, description: "" })),
        }] } })}
        onSubmit={onSubmit}
      />,
    );
    for (const label of selected) fireEvent.click(screen.getByText(label));
    fireEvent.click(screen.getByText("Send"));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      answers: { "Features?": selected },
    }));
  });

  it("keeps a custom multiselect answer containing commas as one value", () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <ComposerPendingInputPanel
        item={makeAskItem({ payload: { questions: [{
          question: "Features?", multiSelect: true,
          options: [{ label: "A", description: "" }],
        }] } })}
        onSubmit={onSubmit}
      />,
    );
    fireEvent.click(screen.getByText("A"));
    fireEvent.change(screen.getByPlaceholderText("Something else…"), {
      target: { value: "custom, answer" },
    });
    fireEvent.click(screen.getByText("Send"));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      answers: { "Features?": ["A", "custom, answer"] },
    }));
  });

  it("multi-question: Next button advances, pagination label updates, Send appears on the last question", () => {
    const item = makeAskItem({ payload: TWO_QUESTIONS });
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const { container } = render(
      <ComposerPendingInputPanel item={item} onSubmit={onSubmit} />,
    );
    // Every question is mounted at once, each with its own free-text row;
    // only the active one is visible.
    expect(container.querySelectorAll("[data-slot=questionnaire-item]")).toHaveLength(2);
    expect(screen.getByTestId("aq-other-0")).toBeInTheDocument();
    expect(screen.getByTestId("aq-other-1")).toBeInTheDocument();
    expect(activeQuestion(container)).toBe("Q1?");
    expect(screen.getByText(/1 of 2/)).toBeInTheDocument();
    // Next is disabled until Q1 is answered.
    const next = screen.getByText("Next") as HTMLButtonElement;
    expect(next).toBeDisabled();
    fireEvent.click(screen.getByText("A1"));
    expect(next).not.toBeDisabled();
    // Advance.
    fireEvent.click(next);
    expect(activeQuestion(container)).toBe("Q2?");
    expect(screen.getByText(/2 of 2/)).toBeInTheDocument();
    // Primary action is now Send.
    const send = screen.getByText("Send") as HTMLButtonElement;
    expect(send).toBeDisabled();
    fireEvent.click(screen.getByText("B1"));
    expect(send).not.toBeDisabled();
    fireEvent.click(send);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        answers: { "Q1?": "A1", "Q2?": "B1" },
      }),
    );
  });

  it("Prev button returns to the previous question and preserves picks", () => {
    const item = makeAskItem({
      payload: {
        questions: [
          {
            header: "A",
            question: "Q1?",
            multiSelect: false,
            options: [
              { label: "A1", description: "" },
              { label: "A2", description: "" },
            ],
          },
          {
            header: "B",
            question: "Q2?",
            multiSelect: false,
            options: [{ label: "B1", description: "" }],
          },
        ],
      },
    });
    const { container } = render(
      <ComposerPendingInputPanel item={item} onSubmit={vi.fn()} />,
    );
    fireEvent.click(screen.getByText("A1"));
    fireEvent.click(screen.getByText("Next"));
    expect(activeQuestion(container)).toBe("Q2?");
    // Prev button (aria-label) goes back.
    fireEvent.click(screen.getByLabelText("Previous question"));
    expect(activeQuestion(container)).toBe("Q1?");
    // A1 is still the selected pick — Next remains enabled immediately.
    const next = screen.getByText("Next") as HTMLButtonElement;
    expect(next).not.toBeDisabled();
  });

  it("digit keys 1-9 toggle the matching option on the current question", () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <ComposerPendingInputPanel item={makeAskItem()} onSubmit={onSubmit} />,
    );
    // No input focus → the digit key lands on the document-level
    // handler (the primitive's own shortcut handling only sees events
    // that originate inside its form).
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "2", bubbles: true }),
      );
    });
    const send = screen.getByText("Send") as HTMLButtonElement;
    expect(send).not.toBeDisabled();
    // Option 2 (Vue) is the pick, so it is what gets submitted.
    fireEvent.click(send);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        answers: { "Which framework should we use?": "Vue" },
      }),
    );
  });

  it("ArrowLeft / ArrowRight page while focus is outside the form", () => {
    const item = makeAskItem({ payload: TWO_QUESTIONS });
    const { container } = render(
      <ComposerPendingInputPanel item={item} onSubmit={vi.fn()} />,
    );
    expect(activeQuestion(container)).toBe("Q1?");
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
    });
    expect(activeQuestion(container)).toBe("Q2?");
    expect(screen.getByText(/2 of 2/)).toBeInTheDocument();
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
      );
    });
    expect(activeQuestion(container)).toBe("Q1?");
  });

  it("Enter outside the form advances, then submits on the last question", () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const item = makeAskItem({ payload: TWO_QUESTIONS });
    const { container } = render(
      <ComposerPendingInputPanel item={item} onSubmit={onSubmit} />,
    );
    const enter = () =>
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
        );
      });
    // Unanswered → Enter is inert (gated forward navigation).
    enter();
    expect(activeQuestion(container)).toBe("Q1?");
    fireEvent.click(screen.getByText("A1"));
    enter();
    expect(activeQuestion(container)).toBe("Q2?");
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("B1"));
    enter();
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ answers: { "Q1?": "A1", "Q2?": "B1" } }),
    );
  });

  it("submits once — a second Send click is swallowed by the in-flight guard", () => {
    const onSubmit = vi.fn(() => new Promise<void>(() => {}));
    render(
      <ComposerPendingInputPanel item={makeAskItem()} onSubmit={onSubmit} />,
    );
    fireEvent.click(screen.getByText("React"));
    const send = screen.getByText("Send") as HTMLButtonElement;
    fireEvent.click(send);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    // The button is disabled while the request is in flight, and the
    // ref guard covers the keyboard path too.
    expect(send).toBeDisabled();
    fireEvent.click(send);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("re-enables Send when the submit promise rejects", async () => {
    const onSubmit = vi.fn().mockRejectedValue(new Error("ipc down"));
    render(
      <ComposerPendingInputPanel item={makeAskItem()} onSubmit={onSubmit} />,
    );
    fireEvent.click(screen.getByText("React"));
    const send = screen.getByText("Send") as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(send);
    });
    expect(send).not.toBeDisabled();
    await act(async () => {
      fireEvent.click(send);
    });
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it("options render real radio/checkbox controls with numbered shortcut chips", () => {
    const { container } = render(
      <ComposerPendingInputPanel item={makeAskItem()} onSubmit={vi.fn()} />,
    );
    // Single-select ⇒ radios grouped under the item name.
    expect(screen.getAllByRole("radio")).toHaveLength(3);
    // Root.items advertises the option labels as choice values, which is
    // what the primitive keys its 1-9 shortcut map off — a mismatch
    // would silently drop the chips.
    expect(
      [
        ...container.querySelectorAll(
          "[data-slot=questionnaire-choice-shortcut]",
        ),
      ].map((el) => el.textContent),
    ).toEqual(["1", "2", "3"]);

    cleanup();
    render(
      <ComposerPendingInputPanel
        item={makeAskItem({
          payload: {
            questions: [
              {
                header: "Features",
                question: "Which features?",
                multiSelect: true,
                options: [
                  { label: "Auth", description: "" },
                  { label: "Billing", description: "" },
                ],
              },
            ],
          },
        })}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
  });

  it("registers no Root.items ↔ rendered-item mismatches in dev mode", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const item = makeAskItem({
      payload: {
        questions: [
          {
            header: "A",
            question: "Q1?",
            multiSelect: false,
            options: [
              { label: "A1", description: "" },
              { label: "A2", description: "" },
            ],
          },
          {
            header: "B",
            question: "Q2?",
            multiSelect: true,
            options: [{ label: "B1", description: "" }],
          },
        ],
      },
    });
    render(<ComposerPendingInputPanel item={item} onSubmit={vi.fn()} />);
    // The primitive validates Root.items against the rendered tree in a
    // microtask and warns on any drift (missing item, wrong choice value
    // or order, required/disabled mismatch).
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByText("A1"));
    fireEvent.click(screen.getByText("Next"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      warn.mock.calls.filter((c) => String(c[0]).includes("[Questionnaire]")),
    ).toEqual([]);
    warn.mockRestore();
  });

  it("digit keys do NOT fire when focus is in the free-text input (composer typing is safe)", () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <ComposerPendingInputPanel
        item={makeAskItem()}
        onSubmit={onSubmit}
      />,
    );
    const free = screen.getByPlaceholderText(
      "Something else…",
    ) as HTMLInputElement;
    free.focus();
    // Dispatch a "2" keydown from inside the input — the guard should
    // bail out so no option toggle happens.
    act(() => {
      free.dispatchEvent(
        new KeyboardEvent("keydown", { key: "2", bubbles: true }),
      );
    });
    // No pick means Send stays disabled — free-text is still empty so
    // the question remains unanswered.
    const send = screen.getByText("Send") as HTMLButtonElement;
    expect(send).toBeDisabled();
  });

  it("Shift+Enter in the free-text input is inert (never advances or submits)", () => {
    const item = makeAskItem({ payload: TWO_QUESTIONS });
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const { container } = render(
      <ComposerPendingInputPanel item={item} onSubmit={onSubmit} />,
    );
    const free = screen.getByTestId("aq-other-0") as HTMLInputElement;
    fireEvent.change(free, { target: { value: "my own answer" } });
    // Shift+Enter must not reach the primitive's form-level Enter branch.
    fireEvent.keyDown(free, { key: "Enter", shiftKey: true });
    expect(activeQuestion(container)).toBe("Q1?");
    expect(onSubmit).not.toHaveBeenCalled();
    // Plain Enter still advances, so the guard is narrow.
    fireEvent.keyDown(free, { key: "Enter" });
    expect(activeQuestion(container)).toBe("Q2?");
    expect(onSubmit).not.toHaveBeenCalled();
    // ...and Shift+Enter on the last question does not submit either.
    const lastFree = screen.getByTestId("aq-other-1") as HTMLInputElement;
    fireEvent.change(lastFree, { target: { value: "another" } });
    fireEvent.keyDown(lastFree, { key: "Enter", shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("renders the keyboard hint row, flipping Enter next -> send on the last question", () => {
    const item = makeAskItem({ payload: TWO_QUESTIONS });
    render(<ComposerPendingInputPanel item={item} onSubmit={vi.fn()} />);
    const hints = screen.getByTestId("aq-hints");
    expect(hints).toBeInTheDocument();
    expect(hints).toHaveTextContent("navigate");
    expect(hints).toHaveTextContent("next");
    // The arrow keys the hint advertises are real <kbd> chips.
    expect(
      [...hints.querySelectorAll("kbd")].map((k) => k.textContent),
    ).toEqual(["←", "→", "Enter"]);
    // Last question: the Enter hint tracks the primary action.
    fireEvent.click(screen.getByText("A1"));
    fireEvent.click(screen.getByText("Next"));
    expect(screen.getByTestId("aq-hints")).toHaveTextContent("send");
  });

  it("option descriptions render through the registry's choice-description slot", () => {
    const { container } = render(
      <ComposerPendingInputPanel item={makeAskItem()} onSubmit={vi.fn()} />,
    );
    // The indicator / shortcut alignment classes key off this slot, so the
    // description must not be a plain span.
    const described = container.querySelectorAll(
      "[data-slot=questionnaire-choice-description]",
    );
    expect([...described].map((n) => n.textContent)).toEqual([
      "Most popular",
      "Simpler",
      "Compiler-based",
    ]);
    expect(
      screen
        .getByTestId("aq-option-0-0")
        .querySelector("[data-slot=questionnaire-choice-description]"),
    ).toHaveTextContent("Most popular");
    // Options without a description render no slot node at all.
    const { container: bare } = render(
      <ComposerPendingInputPanel
        item={makeAskItem({
          payload: {
            questions: [
              {
                header: "A",
                question: "Q1?",
                multiSelect: false,
                options: [{ label: "A1", description: "" }],
              },
            ],
          },
        })}
        onSubmit={vi.fn()}
      />,
    );
    expect(
      bare.querySelectorAll("[data-slot=questionnaire-choice-description]"),
    ).toHaveLength(0);
  });

  it("wraps only options with a non-empty string preview in a preview popover", () => {
    const item = makeAskItem({
      payload: {
        questions: [
          {
            header: "Branch",
            question: "Pick a branch:",
            multiSelect: false,
            options: [
              { label: "main", description: "primary", preview: "diff: 12 files changed" },
              { label: "draft", description: "wip" },
              { label: "blank", description: "", preview: "" },
              // Non-string previews must be coerced to null.
              { label: "num", description: "", preview: 42 },
              { label: "obj", description: "", preview: { nested: "yo" } },
            ],
          },
        ],
      } as unknown as PermissionRequestItem["payload"],
    });
    render(<ComposerPendingInputPanel item={item} onSubmit={vi.fn()} />);
    // The preview content lives inside a Radix HoverCard portal that mounts
    // only after hover, which jsdom can't fully simulate.
    expect(screen.queryByTestId("aq-option-preview-0-0")).not.toBeInTheDocument();
    // Radix HoverCardTrigger sets `data-state` on the slot element it
    // wraps; a bare label without a preview has no such attribute.
    expect(screen.getByTestId("aq-option-0-0")).toHaveAttribute("data-state");
    for (const index of [1, 2, 3, 4]) {
      expect(screen.getByTestId(`aq-option-0-${index}`)).not.toHaveAttribute("data-state");
    }
  });

  it("returns null when the resolution is no longer pending (panel dismounts cleanly)", () => {
    const { container } = render(
      <ComposerPendingInputPanel
        item={makeAskItem({
          resolution: {
            state: "resolved",
            decision: { decision: "allow" },
          },
        })}
        onSubmit={vi.fn()}
      />,
    );
    // The panel should render nothing — the transcript marker in
    // MessageList owns the resolved state.
    expect(container.firstChild).toBeNull();
  });

  it("multi-question payload: previews attach to the correct option on the correct question", () => {
    const item = makeAskItem({
      payload: {
        questions: [
          {
            header: "Q1",
            question: "Q1?",
            multiSelect: false,
            options: [
              { label: "A1", description: "", preview: "preview-A1" },
              { label: "A2", description: "" },
            ],
          },
          {
            header: "Q2",
            question: "Q2?",
            multiSelect: false,
            options: [
              { label: "B1", description: "" },
              { label: "B2", description: "", preview: "preview-B2" },
            ],
          },
        ],
      },
    });
    const { container } = render(
      <ComposerPendingInputPanel item={item} onSubmit={vi.fn()} />,
    );
    // Q1 page: option 0 has preview, option 1 does not.
    expect(screen.getByTestId("aq-option-0-0")).toHaveAttribute("data-state");
    expect(screen.getByTestId("aq-option-0-1")).not.toHaveAttribute(
      "data-state",
    );
    // Advance to Q2.
    fireEvent.click(screen.getByText("A1"));
    fireEvent.click(screen.getByText("Next"));
    expect(activeQuestion(container)).toBe("Q2?");
    // Q2 page: option 0 has no preview, option 1 has the preview.
    expect(screen.getByTestId("aq-option-1-0")).not.toHaveAttribute(
      "data-state",
    );
    expect(screen.getByTestId("aq-option-1-1")).toHaveAttribute("data-state");
  });

  describe("document-level shortcuts stay in their pane", () => {
    function renderInPane(onSubmit = vi.fn()) {
      return render(
        <>
          <button type="button">Sidebar row</button>
          <div data-agent-chat-pane="">
            <div data-testid="transcript" tabIndex={-1}>
              transcript
            </div>
            <div role="treeitem" tabIndex={0}>
              tree row
            </div>
            <ComposerPendingInputPanel item={makeAskItem()} onSubmit={onSubmit} />
          </div>
          <div data-agent-chat-pane="">
            <div data-testid="other-pane" tabIndex={-1}>
              other pane
            </div>
          </div>
        </>,
      );
    }
    const send = () => screen.getByText("Send") as HTMLButtonElement;

    it("ignores keys aimed at a focused control elsewhere in the app", () => {
      renderInPane();
      fireEvent.keyDown(screen.getByText("Sidebar row"), { key: "2" });
      fireEvent.keyDown(screen.getByRole("treeitem"), { key: "2" });
      expect(send()).toBeDisabled();
    });

    it("ignores keys from another pane", () => {
      renderInPane();
      fireEvent.keyDown(screen.getByTestId("other-pane"), { key: "2" });
      expect(send()).toBeDisabled();
    });

    it("lets Enter on a focused button do its own job", () => {
      const onSubmit = vi.fn().mockResolvedValue(undefined);
      renderInPane(onSubmit);
      fireEvent.keyDown(screen.getByTestId("transcript"), { key: "1" });
      expect(send()).not.toBeDisabled();
      fireEvent.keyDown(screen.getByText("Sidebar row"), { key: "Enter" });
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it("drives the form from a passive spot inside its own pane", () => {
      const onSubmit = vi.fn().mockResolvedValue(undefined);
      renderInPane(onSubmit);
      fireEvent.keyDown(screen.getByTestId("transcript"), { key: "2" });
      fireEvent.keyDown(screen.getByTestId("transcript"), { key: "Enter" });
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          answers: { "Which framework should we use?": "Vue" },
        }),
      );
    });
  });

  describe("Skip", () => {
    it("is offered only when the pane can skip", () => {
      const { rerender } = render(
        <ComposerPendingInputPanel item={makeAskItem()} onSubmit={vi.fn()} />,
      );
      expect(screen.queryByTestId("aq-skip")).toBeNull();
      rerender(
        <ComposerPendingInputPanel
          item={makeAskItem()}
          onSubmit={vi.fn()}
          onSkip={vi.fn()}
        />,
      );
      expect(screen.getByTestId("aq-skip")).toHaveTextContent(
        "Skip · answer in chat",
      );
      expect(screen.getByTestId("aq-hints")).toHaveTextContent("Esc skip");
    });

    it("skips on click and on Esc inside the form", () => {
      const onSkip = vi.fn();
      render(
        <ComposerPendingInputPanel
          item={makeAskItem()}
          onSubmit={vi.fn()}
          onSkip={onSkip}
        />,
      );
      fireEvent.click(screen.getByTestId("aq-skip"));
      fireEvent.keyDown(screen.getByText("React"), { key: "Escape" });
      expect(onSkip).toHaveBeenCalledTimes(2);
    });

    it("skips on Esc from a focused choice input", () => {
      const onSkip = vi.fn();
      render(
        <ComposerPendingInputPanel
          item={makeAskItem()}
          onSubmit={vi.fn()}
          onSkip={onSkip}
        />,
      );
      // The native radio covering the row carries the option label as its
      // value; that must not read as typed text.
      fireEvent.keyDown(screen.getByRole("radio", { name: /React/ }), {
        key: "Escape",
      });
      expect(onSkip).toHaveBeenCalledTimes(1);
    });

    it("keeps typed free text: Esc there does not skip", () => {
      const onSkip = vi.fn();
      render(
        <ComposerPendingInputPanel
          item={makeAskItem()}
          onSubmit={vi.fn()}
          onSkip={onSkip}
        />,
      );
      const free = screen.getByPlaceholderText("Something else…");
      fireEvent.change(free, { target: { value: "neither" } });
      fireEvent.keyDown(free, { key: "Escape" });
      // Focus elsewhere in the form must not discard the text either.
      fireEvent.keyDown(screen.getByRole("radio", { name: /React/ }), {
        key: "Escape",
      });
      expect(onSkip).not.toHaveBeenCalled();
    });
  });
});
