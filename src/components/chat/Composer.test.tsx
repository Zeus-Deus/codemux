/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";

// Provider slash-command discovery runs on every popup open. Mock the
// IPC so the COMMANDS group resolves empty instead of hitting the
// unmocked Tauri bridge (which rejects and leaves a sticky error entry
// in the shared store that can bleed across tests).
vi.mock("@/tauri/commands", async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    listChatSlashCommands: vi.fn(),
    agentChatListSessionMentions: vi.fn(),
  };
});

import { Composer } from "./Composer";
import {
  agentChatListSessionMentions,
  listChatSlashCommands,
} from "@/tauri/commands";
import { useProviderCommandsStore } from "@/stores/provider-commands-store";
import type { ChatModelInfo } from "@/tauri/types";
import type { Attachment } from "@/stores/agent-chat-store";

type ComposerProps = ComponentProps<typeof Composer>;

const listChatSlashCommandsMock =
  listChatSlashCommands as unknown as ReturnType<typeof vi.fn>;
const listSessionMentionsMock =
  agentChatListSessionMentions as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  // Reset the shared provider-commands cache + IPC mock so each test
  // starts from a clean, empty-resolving COMMANDS group.
  useProviderCommandsStore.getState().invalidate();
  listChatSlashCommandsMock.mockReset();
  listChatSlashCommandsMock.mockResolvedValue([]);
  listSessionMentionsMock.mockReset();
  listSessionMentionsMock.mockResolvedValue([]);
});

afterEach(() => cleanup());

function baseProps(): ComposerProps {
  return {
    draft: "",
    cwd: "/home/user",
    provider: "claude",
    model: null,
    permissionMode: null,
    effort: null,
    contextWindow: null,
    activeModel: null,
    effortLabelMap: {},
    permissionModes: null,
    ultrathinkInBodyText: false,
    streaming: false,
    sessionReady: true,
    showProviderPicker: false,
    mode: "default",
    onDraftChange: vi.fn(),
    onSubmit: vi.fn(),
    onStop: vi.fn(),
    onProviderModelChange: vi.fn(),
    onModelChange: vi.fn(),
    onPermissionModeChange: vi.fn(),
    onEffortChange: vi.fn(),
    onContextWindowChange: vi.fn(),
    onModeActivate: vi.fn(),
    onModeRemove: vi.fn(),
  };
}

function renderComposer(props: Partial<ComposerProps> = {}) {
  return render(
    <TooltipProvider>
      <Composer {...baseProps()} {...props} />
    </TooltipProvider>,
  );
}

describe("Composer", () => {
  it("opens remote delegation without submitting or replacing the parent draft", async () => {
    const onDelegateTask = vi.fn();
    const onSubmit = vi.fn();
    const onDraftChange = vi.fn();
    const { getByRole, findByText, container } = renderComposer({
      draft: "Keep this unsent draft",
      onDelegateTask,
      onSubmit,
      onDraftChange,
    } as Partial<ComposerProps>);

    fireEvent.click(getByRole("button", { name: "Add context or change mode" }));
    fireEvent.click(await findByText("Run on host…"));

    expect(onDelegateTask).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onDraftChange).not.toHaveBeenCalled();
    expect(container.querySelector("textarea")).toHaveValue("Keep this unsent draft");
  });

  it("submits an empty draft only while a queued message with images is being edited", () => {
    const onSubmit = vi.fn();
    const { container, rerender } = renderComposer({ draft: "", onSubmit });
    const send = () => container.querySelector('button[aria-label="Send"]') as HTMLButtonElement;
    expect(send().disabled).toBe(true);
    rerender(
      <TooltipProvider>
        <Composer {...baseProps()} draft="" onSubmit={onSubmit} submitWhenEmpty />
      </TooltipProvider>,
    );
    expect(send().disabled).toBe(false);
    fireEvent.keyDown(container.querySelector("textarea")!, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it("uses Ctrl+Enter for background send only when the surface supports it", () => {
    const onSubmit = vi.fn();
    const onBackgroundSubmit = vi.fn();
    const { container, rerender } = renderComposer({ draft: "hello", onSubmit, onBackgroundSubmit });
    const textarea = container.querySelector("textarea")!;
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true, shiftKey: true });
    expect(onBackgroundSubmit).not.toHaveBeenCalled();
    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(onBackgroundSubmit).not.toHaveBeenCalled();
    fireEvent.compositionEnd(textarea);
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(onBackgroundSubmit).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledOnce();
    fireEvent.keyDown(textarea, { key: "Enter", altKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onBackgroundSubmit).toHaveBeenCalledOnce();

    rerender(<TooltipProvider><Composer {...baseProps()} draft="reply" onSubmit={onSubmit} /></TooltipProvider>);
    fireEvent.keyDown(container.querySelector("textarea")!, { key: "Enter", ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(3);
  });

  it("keeps Enter-to-queue enabled while native configuration is frozen", () => {
    const onSubmit = vi.fn();
    const onModeActivate = vi.fn();
    const { container, getByText } = renderComposer({
      provider: "grok",
      draft: "queued follow-up",
      streaming: true,
      configurationReady: false,
      onSubmit,
      onModeActivate,
    });

    const textarea = container.querySelector("textarea")!;
    expect(getByText("Enter to queue")).toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledOnce();

    fireEvent.keyDown(textarea, { key: "Tab", shiftKey: true });
    expect(onModeActivate).not.toHaveBeenCalled();
  });

  describe("focus handoff", () => {
    it("focuses the textarea when a layout transition requests it", () => {
      const { container } = renderComposer({ focusOnMount: true });
      expect(document.activeElement).toBe(container.querySelector("textarea"));
    });

    it("does not steal focus on a normal mount", () => {
      const outside = document.createElement("button");
      document.body.appendChild(outside);
      outside.focus();

      renderComposer();

      expect(document.activeElement).toBe(outside);
      outside.remove();
    });
  });

  describe("error banner (§8)", () => {
    it("renders the banner when errorMessage is set", () => {
      const { getByRole } = renderComposer({
        errorMessage: "workspace creation failed",
      });
      const alert = getByRole("alert");
      expect(alert.textContent).toContain("Send failed");
      expect(alert.textContent).toContain("workspace creation failed");
      expect(alert.textContent).toContain("Press Enter to retry");
    });

    it("does not render the banner when errorMessage is null", () => {
      const { queryByRole } = renderComposer({ errorMessage: null });
      expect(queryByRole("alert")).toBeNull();
    });

    it("does not render the banner when errorMessage is undefined (omitted)", () => {
      const { queryByRole } = renderComposer();
      expect(queryByRole("alert")).toBeNull();
    });
  });

  it("renders manual-entry guidance without calling a successful launch a failure", () => {
    const { getByRole, queryByRole } = renderComposer({
      noticeMessage: "Agent opened. Copy this prompt into the terminal agent.",
    });
    expect(getByRole("status")).toHaveTextContent("Copy this prompt");
    expect(queryByRole("alert")).toBeNull();
    expect(getByRole("status")).not.toHaveTextContent("Press Enter to retry");
  });

  it("offers a copy action with manual-entry guidance", () => {
    const onClick = vi.fn();
    const { getByRole } = renderComposer({
      noticeMessage: "Agent opened without this prompt.",
      noticeAction: { label: "Copy prompt", onClick },
    });
    fireEvent.click(getByRole("button", { name: "Copy prompt" }));
    expect(onClick).toHaveBeenCalledOnce();
  });

  describe("showStopButton (§6.5)", () => {
    it("hides the Stop button while streaming when showStopButton=false", () => {
      const { container } = renderComposer({
        streaming: true,
        showStopButton: false,
      });
      expect(container.querySelector('button[aria-label="Stop"]')).toBeNull();
      // The Send button remains visible but disabled, so the draft
      // composer still reads as 'working…' to the user.
      const send = container.querySelector(
        'button[aria-label="Send"]',
      ) as HTMLButtonElement | null;
      expect(send).not.toBeNull();
      expect(send!.disabled).toBe(true);
    });

    it("renders the Stop button while streaming by default", () => {
      const { container } = renderComposer({ streaming: true });
      expect(container.querySelector('button[aria-label="Stop"]')).not.toBeNull();
    });

    it("names the stop key in the Stop button's tooltip", () => {
      const { container } = renderComposer({ streaming: true });
      // Focus opens the app tooltip at once; hover would wait out its delay.
      fireEvent.focus(container.querySelector('button[aria-label="Stop"]')!);
      expect(screen.getByRole("tooltip")).toHaveTextContent("Stop (Esc)");
    });
  });

  describe("keyboard stop", () => {
    afterEach(() => vi.useRealTimers());

    function pressIn(container: HTMLElement, init: KeyboardEventInit) {
      fireEvent.keyDown(container.querySelector("textarea")!, init);
      act(() => {
        vi.runAllTimers();
      });
    }

    it("stops a running agent on Escape", () => {
      vi.useFakeTimers();
      const onStop = vi.fn();
      const { container } = renderComposer({ streaming: true, onStop });
      pressIn(container, { key: "Escape" });
      expect(onStop).toHaveBeenCalledOnce();
    });

    it("leaves Escape alone when nothing is running or Stop is hidden", () => {
      vi.useFakeTimers();
      const onStop = vi.fn();
      const idle = renderComposer({ onStop });
      pressIn(idle.container, { key: "Escape" });
      idle.unmount();
      const hidden = renderComposer({ streaming: true, showStopButton: false, onStop });
      pressIn(hidden.container, { key: "Escape" });
      expect(onStop).not.toHaveBeenCalled();
    });

    it("yields Escape to anything that claimed it first", () => {
      vi.useFakeTimers();
      const onStop = vi.fn();
      // Stands in for the composer strip or the subagent drill-in closing.
      const claim = (e: KeyboardEvent) => e.preventDefault();
      window.addEventListener("keydown", claim);
      try {
        const { container } = renderComposer({ streaming: true, onStop });
        pressIn(container, { key: "Escape" });
      } finally {
        window.removeEventListener("keydown", claim);
      }
      expect(onStop).not.toHaveBeenCalled();
    });

    it("stops on Ctrl+C only while the composer is empty", () => {
      vi.useFakeTimers();
      const onStop = vi.fn();
      const typed = renderComposer({ streaming: true, draft: "half a thought", onStop });
      pressIn(typed.container, { key: "c", ctrlKey: true });
      expect(onStop).not.toHaveBeenCalled();
      typed.unmount();

      const empty = renderComposer({ streaming: true, onStop });
      pressIn(empty.container, { key: "c", ctrlKey: true });
      expect(onStop).toHaveBeenCalledOnce();
    });
  });

  describe("zone1Override (§12)", () => {
    it("replaces the default cwd strip when provided", () => {
      const { container, queryByText } = renderComposer({
        zone1Override: <button aria-label="custom-picker">Pick a project</button>,
        cwd: "/home/user/projects/foo",
      });
      // Default cwd label hidden.
      expect(queryByText("/home/user/projects/foo")).toBeNull();
      // Override rendered in the Zone 1 slot.
      expect(
        container.querySelector('button[aria-label="custom-picker"]'),
      ).not.toBeNull();
    });

    it("falls back to the cwd label when no override is provided", () => {
      const { getByText } = renderComposer({
        cwd: "/home/user/projects/foo",
      });
      expect(getByText("/home/user/projects/foo")).toBeInTheDocument();
    });

    it("hides the cwd strip when both override and cwd are absent", () => {
      const { container } = renderComposer({ cwd: null });
      // Nothing rendered above the textarea.
      expect(container.textContent).not.toContain("Home");
    });

    it("renders nothing above the textarea when the override is null (running chat)", () => {
      const { queryByText } = renderComposer({
        zone1Override: null,
        cwd: "/home/user/projects/foo",
      });
      // `null` suppresses the default cwd label — a running chat keeps
      // its scope in the Context Row below the composer instead.
      expect(queryByText("/home/user/projects/foo")).toBeNull();
    });
  });

  describe("belowComposerSlot (Thread Scope redesign)", () => {
    it("renders the slot below the composer card when provided", () => {
      const { container, getByText } = renderComposer({
        belowComposerSlot: <div>scope row here</div>,
      });
      expect(getByText("scope row here")).toBeInTheDocument();
      // Below the composer-wrapper card in DOM order, not above it.
      const wrapper = container.querySelector(
        '[data-testid="composer-wrapper"]',
      )!;
      const slot = getByText("scope row here");
      expect(wrapper.compareDocumentPosition(slot)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    });

    it("renders nothing under the box when belowComposerSlot is omitted", () => {
      const { container } = renderComposer();
      const wrapper = container.querySelector(
        '[data-testid="composer-wrapper"]',
      )!;
      expect(wrapper.nextElementSibling).toBeNull();
      expect(container.querySelector('[data-testid="composer-chin"]')).toBeNull();
    });
  });

  describe("staged attachment chip strip (Step 8 Stage 1 — image-only post-2.1)", () => {
    // Stage 2.1 moved file/folder chips inside the textarea (rendered
    // by the mirror overlay). The above-textarea strip is now
    // reserved for image attachments, which can't live inline as
    // text. These tests use image kind so the strip mechanism stays
    // covered for Stage 6.
    function makeImageAttachment(overrides: Partial<Attachment> = {}): Attachment {
      return {
        id: "img-1",
        kind: "image",
        ref: "image:1",
        metadata: { label: "screenshot.png" },
        ...overrides,
      };
    }

    it("does not render the strip when stagedAttachments is empty", () => {
      const { queryByTestId } = renderComposer();
      expect(queryByTestId("composer-attachment-strip")).toBeNull();
    });

    it("does not render the strip when only file/folder kinds are staged (those go inline)", () => {
      const { queryByTestId } = renderComposer({
        stagedAttachments: [
          {
            id: "a",
            kind: "file",
            ref: "/repo/Composer.tsx",
            metadata: { label: "Composer.tsx" },
          },
        ],
      });
      expect(queryByTestId("composer-attachment-strip")).toBeNull();
    });

    it("renders one chip per image attachment in the strip", () => {
      const { getByTestId, getByText } = renderComposer({
        stagedAttachments: [
          makeImageAttachment({ id: "a", metadata: { label: "a.png" } }),
          makeImageAttachment({ id: "b", metadata: { label: "b.png" } }),
          makeImageAttachment({ id: "c", metadata: { label: "c.png" } }),
        ],
      });
      const strip = getByTestId("composer-attachment-strip");
      expect(strip).toBeInTheDocument();
      expect(getByText("a.png")).toBeInTheDocument();
      expect(getByText("b.png")).toBeInTheDocument();
      expect(getByText("c.png")).toBeInTheDocument();
    });

    it("file attachments are NOT rendered in the strip even if interleaved with images", () => {
      const { getByTestId, getByText, queryByText } = renderComposer({
        stagedAttachments: [
          {
            id: "f",
            kind: "file",
            ref: "/repo/Composer.tsx",
            metadata: { label: "Composer.tsx" },
          },
          makeImageAttachment({ id: "i", metadata: { label: "shot.png" } }),
        ],
      });
      const strip = getByTestId("composer-attachment-strip");
      expect(strip).toBeInTheDocument();
      expect(getByText("shot.png")).toBeInTheDocument();
      // The file's basename never reaches the strip. The mirror
      // shows it inline only when the matching `@<basename>` token
      // is in the textarea — empty draft means no chip anywhere.
      expect(queryByText("Composer.tsx")).toBeNull();
    });

    it("calls onRemoveAttachment with the chip id when X is clicked on an image chip", () => {
      const onRemoveAttachment = vi.fn();
      const { getByLabelText } = renderComposer({
        stagedAttachments: [makeImageAttachment()],
        onRemoveAttachment,
      });
      fireEvent.click(getByLabelText("Remove screenshot.png"));
      expect(onRemoveAttachment).toHaveBeenCalledWith("img-1");
    });

    it("the strip wraps gracefully (chip strip uses flex-wrap)", () => {
      const { getByTestId } = renderComposer({
        stagedAttachments: Array.from({ length: 8 }).map((_, i) =>
          makeImageAttachment({ id: `img-${i}`, metadata: { label: `i${i}.png` } }),
        ),
      });
      const strip = getByTestId("composer-attachment-strip");
      expect(strip.className).toContain("flex-wrap");
    });
  });

  describe("mode tab on the card's top edge", () => {
    // The active mode is a tab attached to the top edge of the composer
    // frame, not a chip in the attachment strip.
    it("renders a Plan tab above the card, outside the attachment strip", () => {
      const { getByTestId, getByRole, queryByTestId } = renderComposer({
        mode: "plan",
      });
      const tab = getByRole("status", { name: /Plan mode active/i });
      expect(queryByTestId("composer-attachment-strip")).toBeNull();
      expect(getByTestId("composer-wrapper")).not.toContainElement(tab);
      expect(
        getByTestId("composer-mode-tab").compareDocumentPosition(
          getByTestId("composer-wrapper"),
        ) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    it("sits on the box's top edge, below anything docked in the strip slot", () => {
      const { getByTestId } = renderComposer({
        mode: "ask",
        stripSlot: <div data-testid="docked-strip" />,
      });
      const tab = getByTestId("composer-mode-tab");
      expect(
        tab.compareDocumentPosition(getByTestId("docked-strip")) &
          Node.DOCUMENT_POSITION_PRECEDING,
      ).toBeTruthy();
      expect(tab.nextElementSibling).toBe(getByTestId("composer-wrapper"));
    });

    it("renders no tab and no strip when mode is default", () => {
      const { queryByTestId } = renderComposer({ mode: "default" });
      expect(queryByTestId("composer-mode-tab")).toBeNull();
      expect(queryByTestId("composer-attachment-strip")).toBeNull();
    });

    it("keeps image attachment chips in the strip next to a mode tab", () => {
      const { getByTestId } = renderComposer({
        mode: "ask",
        stagedAttachments: [
          {
            id: "img-1",
            kind: "image",
            ref: "image:1",
            metadata: { label: "shot.png" },
          },
        ],
      });
      const strip = getByTestId("composer-attachment-strip");
      expect(strip).toHaveTextContent("shot.png");
      expect(strip).not.toHaveTextContent("Ask");
    });

    it("clicking the tab's leave button calls onModeRemove", () => {
      const onModeRemove = vi.fn();
      const { getByRole } = renderComposer({
        mode: "debug",
        onModeRemove,
      });
      fireEvent.click(getByRole("button", { name: "Leave Debug mode" }));
      expect(onModeRemove).toHaveBeenCalled();
    });

    it("leaving a mode from its tab hands the caret back to the message", () => {
      const { getByRole } = renderComposer({ mode: "plan" });
      const leave = getByRole("button", { name: "Leave Plan mode" });
      leave.focus();
      fireEvent.click(leave);
      expect(document.activeElement?.tagName).toBe("TEXTAREA");
    });
  });

  describe("inline attachment chip in the mirror (Step 8 Stage 2.1)", () => {
    // The mirror overlay paints a chip-style background on
    // `@<basename>` tokens whose basename matches a staged
    // file/folder attachment. Verifies the token is recognised and
    // the chip's loading/error state classes apply.
    it("does not paint a chip when the token has no matching attachment", () => {
      const { container } = renderComposer({ draft: "@unknown.ts" });
      // A bare `@unknown.ts` with no slice match falls through as
      // plain prose — no chip span.
      expect(
        container.querySelector('[data-testid^="composer-attachment-token-"]'),
      ).toBeNull();
    });

    it("paints a chip on @<basename> when the staged attachment matches", () => {
      const { getByTestId } = renderComposer({
        draft: "look at @Composer.tsx now",
        stagedAttachments: [
          {
            id: "f",
            kind: "file",
            ref: "/repo/src/components/chat/Composer.tsx",
            metadata: { label: "Composer.tsx" },
          },
        ],
      });
      const chip = getByTestId("composer-attachment-token-Composer.tsx");
      expect(chip).toBeInTheDocument();
      expect(chip).toHaveAttribute("data-tint", "neutral");
      expect(chip.textContent).toBe("@Composer.tsx");
    });

    it("dims the chip when the attachment is loading", () => {
      const { getByTestId } = renderComposer({
        draft: "look at @Composer.tsx",
        stagedAttachments: [
          {
            id: "f",
            kind: "file",
            ref: "/repo/Composer.tsx",
            metadata: { label: "Composer.tsx", isLoading: true },
          },
        ],
      });
      const chip = getByTestId("composer-attachment-token-Composer.tsx");
      expect(chip.className).toContain("text-subtle-foreground");
      expect(chip.getAttribute("data-loading")).toBe("true");
    });

    it("renders a destructive chip when the attachment has an error", () => {
      const { getByTestId } = renderComposer({
        draft: "look at @Composer.tsx",
        stagedAttachments: [
          {
            id: "f",
            kind: "file",
            ref: "/repo/Composer.tsx",
            metadata: {
              label: "Composer.tsx",
              error: "permission denied",
            },
          },
        ],
      });
      const chip = getByTestId("composer-attachment-token-Composer.tsx");
      expect(chip.className).toContain("text-bad");
      expect(chip.getAttribute("data-error")).toBe("true");
    });
  });

  describe("post-materialize picker visibility (Stage C Effort-lock fix)", () => {
    // A capability payload mimicking what `provider-capabilities-store`
    // returns for Claude Opus 4.7 after Rust hydration — the draft
    // materialize flow seeds this onto the slice.
    const fullActiveModel: ChatModelInfo = {
      id: "claude-opus-4-7",
      label: "Claude Opus 4.7",
      description: "Strongest Claude model",
      effort_levels: ["low", "medium", "high", "xhigh", "max"],
      default_effort: "xhigh",
      prompt_injected_effort_levels: ["ultrathink"],
      // Highest-is-default rule: 1M is flagged default in
      // production. With always-render the picker shows up either
      // way, so the test below deliberately exercises a non-default
      // selection to keep assertions discriminating.
      context_window_options: [
        { value: "200k", label: "200k", is_default: false },
        { value: "1m", label: "1M", is_default: true },
      ],
      supports_adaptive_thinking: true,
      supports_thinking_toggle: false,
      supports_fast_mode: false,
      supports_images: true,
      sub_provider: null,
      is_free: false,
    };

    it("renders ReasoningPicker when activeModel is populated (not null)", () => {
      const { container } = renderComposer({
        model: "claude-opus-4-7",
        effort: "xhigh",
        activeModel: fullActiveModel,
        effortLabelMap: {
          low: "Low",
          medium: "Medium",
          high: "High",
          xhigh: "Extra High",
          max: "Max",
          ultrathink: "Ultrathink",
        },
      });
      const buttons = Array.from(
        container.querySelectorAll<HTMLButtonElement>("button"),
      );
      // ReasoningPicker's trigger shows the combined "Effort · Context"
      // label ("Extra High · 1M" here — contextWindow falls back to
      // the model's is_default via Option C). Presence of that text is
      // proof the picker rendered rather than returning null.
      const reasoningTrigger = buttons.find((b) =>
        b.textContent?.includes("Extra High"),
      );
      expect(reasoningTrigger).toBeDefined();
      expect(reasoningTrigger?.disabled).toBe(false);
    });

    it("renders the context-window label in the ReasoningPicker pill, even on the default", () => {
      // Always-render rule (Stage C follow-up): the pill shows up
      // whether the user is on the default (1M) or on a non-default
      // option. Verify both.
      const onDefault = renderComposer({
        model: "claude-opus-4-7",
        contextWindow: "1m",
        activeModel: fullActiveModel,
      });
      expect(onDefault.container.textContent).toContain("1M");
      cleanup();
      const onNonDefault = renderComposer({
        model: "claude-opus-4-7",
        contextWindow: "200k",
        activeModel: fullActiveModel,
      });
      expect(onNonDefault.container.textContent).toContain("200k");
    });

    it("hides both pickers when activeModel is null (regression guard)", () => {
      const { container } = renderComposer({
        model: null,
        activeModel: null,
      });
      // Neither "Extra High" nor "200k" should appear anywhere.
      expect(container.textContent).not.toContain("Extra High");
      expect(container.textContent).not.toContain("200k");
    });
  });

  describe("Stage 3 — mode integration", () => {
    it("swaps the textarea placeholder to match the active mode", () => {
      const { getByPlaceholderText } = renderComposer({
        mode: "plan",
        sessionReady: true,
      });
      expect(
        getByPlaceholderText("Plan and design before coding…"),
      ).toBeInTheDocument();
    });

    it("uses the live-session default placeholder when mode is default", () => {
      const { getByPlaceholderText } = renderComposer({
        mode: "default",
        sessionReady: true,
      });
      expect(
        getByPlaceholderText("Reply or steer the agent…"),
      ).toBeInTheDocument();
    });

    it("uses the draft-variant default placeholder when isDraft is set", () => {
      const { getByPlaceholderText } = renderComposer({
        mode: "default",
        sessionReady: true,
        isDraft: true,
      });
      expect(
        getByPlaceholderText("Describe what you want the agent to do…"),
      ).toBeInTheDocument();
    });

    it("shows the progress placeholder only while a session is really starting", () => {
      const starting = renderComposer({
        mode: "default",
        sessionReady: false,
        isDraft: true,
      });
      expect(
        starting.getByPlaceholderText("Starting session…"),
      ).toBeInTheDocument();
      starting.unmount();

      // Parked on the runtime-intent gate: nothing is starting, and the
      // first keystroke is what starts it, so invite input instead.
      const gated = renderComposer({
        mode: "default",
        sessionReady: false,
        sessionAwaitingIntent: true,
        isDraft: true,
      });
      expect(
        gated.getByPlaceholderText("Describe what you want the agent to do…"),
      ).toBeInTheDocument();
    });

    // Stage 8 replaces the auto-activate-on-typing flow with a popup.
    // See the "Stage 8 — slash command popup" describe block below.
  });

  describe("Stage 8 — slash command popup", () => {
    /**
     * Helper: simulate the user typing into the textarea. Sets the
     * native value and fires an `input` event so React's controlled-
     * input handlers run, plus updates `selectionStart` so the
     * cursor-aware slash detection can find the slash.
     */
    function type(textarea: HTMLTextAreaElement, value: string, cursor?: number) {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      setter?.call(textarea, value);
      const cur = cursor ?? value.length;
      textarea.setSelectionRange(cur, cur);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    }

    function getTextarea(container: HTMLElement) {
      return container.querySelector("textarea") as HTMLTextAreaElement;
    }

    it("typing '/' at the start opens the popup with all three modes", () => {
      const { container, queryByTestId } = renderComposer({ mode: "default" });
      expect(queryByTestId("slash-command-popup")).toBeNull();
      type(getTextarea(container), "/");
      expect(queryByTestId("slash-command-popup")).not.toBeNull();
      expect(queryByTestId("slash-item-mode:plan")).not.toBeNull();
      expect(queryByTestId("slash-item-mode:ask")).not.toBeNull();
      expect(queryByTestId("slash-item-mode:debug")).not.toBeNull();
    });

    it("keeps Grok Plan and Ask slash commands non-selectable", () => {
      const onModeActivate = vi.fn();
      const { container, getByTestId } = renderComposer({
        provider: "grok",
        mode: "default",
        onModeActivate,
      });
      const textarea = getTextarea(container);

      type(textarea, "/");

      expect(getByTestId("slash-item-mode:plan")).toHaveAttribute(
        "data-disabled",
        "true",
      );
      expect(getByTestId("slash-item-mode:ask")).toHaveAttribute(
        "data-disabled",
        "true",
      );
      expect(getByTestId("slash-item-mode:debug")).toHaveAttribute(
        "data-disabled",
        "false",
      );

      type(textarea, "/plan");
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(onModeActivate).not.toHaveBeenCalled();
    });

    it("refetches Grok's live command snapshot when the popup reopens", async () => {
      const { container, queryByTestId } = renderComposer({
        provider: "grok",
      });
      const textarea = getTextarea(container);

      type(textarea, "/");
      await waitFor(() =>
        expect(listChatSlashCommandsMock).toHaveBeenCalledTimes(1),
      );
      type(textarea, "plain text");
      expect(queryByTestId("slash-command-popup")).toBeNull();
      type(textarea, "/");

      await waitFor(() =>
        expect(listChatSlashCommandsMock).toHaveBeenCalledTimes(2),
      );
      expect(listChatSlashCommandsMock).toHaveBeenLastCalledWith(
        "grok",
        "/home/user",
        true,
        null,
      );
    });

    it("filters items as the user types (/pl → only Plan)", () => {
      const { container, queryByTestId } = renderComposer({ mode: "default" });
      const textarea = getTextarea(container);
      type(textarea, "/pl");
      expect(queryByTestId("slash-item-mode:plan")).not.toBeNull();
      expect(queryByTestId("slash-item-mode:ask")).toBeNull();
      expect(queryByTestId("slash-item-mode:debug")).toBeNull();
    });

    it("opens the popup when '/' is typed mid-prose after a space", () => {
      const { container, queryByTestId } = renderComposer({
        mode: "default",
        draft: "hello ",
      });
      const textarea = getTextarea(container);
      type(textarea, "hello /pl");
      expect(queryByTestId("slash-command-popup")).not.toBeNull();
      expect(queryByTestId("slash-item-mode:plan")).not.toBeNull();
    });

    it("does NOT open when '/' is inside a word", () => {
      const { container, queryByTestId } = renderComposer({ mode: "default" });
      const textarea = getTextarea(container);
      type(textarea, "a/b");
      expect(queryByTestId("slash-command-popup")).toBeNull();
    });

    it("Enter on a highlighted item activates the mode and strips the slash text", () => {
      const onDraftChange = vi.fn();
      const onModeActivate = vi.fn();
      const { container } = renderComposer({
        mode: "default",
        onDraftChange,
        onModeActivate,
      });
      const textarea = getTextarea(container);
      type(textarea, "/pl");
      // After filter, only Plan is visible — auto-highlighted by the
      // useEffect that initialises highlight to the first visible item.
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(onModeActivate).toHaveBeenCalledWith("plan");
      // Composer asks the parent to drop the typed `/pl` from the draft.
      expect(onDraftChange).toHaveBeenLastCalledWith("");
    });

    it("Enter mid-prose preserves text before the slash", () => {
      const onDraftChange = vi.fn();
      const onModeActivate = vi.fn();
      const { container } = renderComposer({
        mode: "default",
        draft: "hello ",
        onDraftChange,
        onModeActivate,
      });
      const textarea = getTextarea(container);
      type(textarea, "hello /pl");
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(onModeActivate).toHaveBeenCalledWith("plan");
      // Last call from the picker handler — the text before the slash
      // is preserved verbatim, the slash and "pl" are stripped.
      expect(onDraftChange).toHaveBeenLastCalledWith("hello ");
    });

    it("Esc closes the popup, and the slash is reported back to the parent (preserved)", () => {
      const onDraftChange = vi.fn();
      const onModeActivate = vi.fn();
      const { container, queryByTestId } = renderComposer({
        mode: "default",
        onDraftChange,
        onModeActivate,
      });
      const textarea = getTextarea(container);
      type(textarea, "/");
      expect(queryByTestId("slash-command-popup")).not.toBeNull();
      // The slash made it through to the parent — typing always reports
      // the literal value; the popup is purely a UI layer.
      expect(onDraftChange).toHaveBeenCalledWith("/");

      fireEvent.keyDown(textarea, { key: "Escape" });
      expect(queryByTestId("slash-command-popup")).toBeNull();
      // No mode activation happened, so the user's `/` survives in
      // whatever state the parent decides to render.
      expect(onModeActivate).not.toHaveBeenCalled();
    });

    it("Arrow keys follow visible rows and stop at both ends without leaving the textarea", () => {
      const { container } = renderComposer({ mode: "default" });
      const textarea = getTextarea(container);
      type(textarea, "/");
      const rows = Array.from(container.querySelectorAll('[data-testid^="slash-item-"]'));
      expect(rows[0]).toHaveAttribute("data-testid", "slash-item-mode:plan");
      for (const row of rows) {
        expect(row, row.getAttribute("data-testid") ?? "row").toHaveAttribute("data-selected", "true");
        fireEvent.keyDown(textarea, { key: "ArrowDown" });
      }
      for (let i = 0; i < 20; i++) fireEvent.keyDown(textarea, { key: "ArrowDown", repeat: true });
      expect(rows[rows.length - 1]).toHaveAttribute("data-selected", "true");
      for (let i = 0; i < rows.length + 20; i++) fireEvent.keyDown(textarea, { key: "ArrowUp" });
      expect(rows[0]).toHaveAttribute("data-selected", "true");
      expect(document.activeElement === textarea || !document.activeElement?.closest('[data-testid="slash-command-popup"]')).toBe(true);
    });

    it("stops a held arrow at key release instead of replaying queued repeats", () => {
      const { container } = renderComposer({ mode: "default" });
      const textarea = getTextarea(container);
      type(textarea, "/");
      const rows = Array.from(container.querySelectorAll('[data-testid^="slash-item-"]'));
      const callbacks: FrameRequestCallback[] = [];
      const frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
        callbacks.push(callback);
        return callbacks.length;
      });
      const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
      try {
        fireEvent.keyDown(textarea, { key: "ArrowDown" });
        for (let i = 0; i < 40; i++) fireEvent.keyDown(textarea, { key: "ArrowDown", repeat: true });
        expect(rows[1]).toHaveAttribute("data-selected", "true");
        expect(callbacks).toHaveLength(1);
        act(() => callbacks[0](performance.now()));
        expect(rows[2]).toHaveAttribute("data-selected", "true");
        fireEvent.keyDown(textarea, { key: "ArrowDown", repeat: true });
        fireEvent.keyUp(textarea, { key: "ArrowDown" });
        expect(cancel).toHaveBeenCalled();
        act(() => callbacks[1](performance.now()));
        fireEvent.keyDown(textarea, { key: "ArrowDown", repeat: true });
        expect(rows[2]).toHaveAttribute("data-selected", "true");
        expect(callbacks).toHaveLength(2);
      } finally {
        frame.mockRestore();
        cancel.mockRestore();
      }
    });

    it("hides the active mode from the popup items", () => {
      const { container, queryByTestId } = renderComposer({ mode: "plan" });
      const textarea = getTextarea(container);
      type(textarea, "/");
      expect(queryByTestId("slash-item-mode:plan")).toBeNull();
      expect(queryByTestId("slash-item-mode:ask")).not.toBeNull();
      expect(queryByTestId("slash-item-mode:debug")).not.toBeNull();
    });

    /**
     * Regression for the user-reported bug where the popup auto-closed
     * once the user typed past the slash. Mirrors a real-world typing
     * pattern: each character arrives in its own input event.
     */
    it("popup stays open through incremental typing of '/', '/p', '/pl'", () => {
      const { container, queryByTestId } = renderComposer({ mode: "default" });
      const textarea = getTextarea(container);
      type(textarea, "/");
      expect(queryByTestId("slash-command-popup")).not.toBeNull();
      type(textarea, "/p");
      expect(queryByTestId("slash-command-popup")).not.toBeNull();
      // After "/p" the filter narrows to Plan only.
      expect(queryByTestId("slash-item-mode:plan")).not.toBeNull();
      expect(queryByTestId("slash-item-mode:ask")).toBeNull();
      type(textarea, "/pl");
      expect(queryByTestId("slash-command-popup")).not.toBeNull();
      expect(queryByTestId("slash-item-mode:plan")).not.toBeNull();
      expect(queryByTestId("slash-item-mode:ask")).toBeNull();
      expect(queryByTestId("slash-item-mode:debug")).toBeNull();
    });

    it("typing /de filters to Debug only and keeps the popup open", () => {
      const { container, queryByTestId } = renderComposer({ mode: "default" });
      const textarea = getTextarea(container);
      type(textarea, "/de");
      expect(queryByTestId("slash-command-popup")).not.toBeNull();
      expect(queryByTestId("slash-item-mode:debug")).not.toBeNull();
      expect(queryByTestId("slash-item-mode:plan")).toBeNull();
      expect(queryByTestId("slash-item-mode:ask")).toBeNull();
    });

    it("typing /zzz keeps the popup open with the empty-state message", () => {
      const { container, queryByTestId, getByText } = renderComposer({
        mode: "default",
      });
      const textarea = getTextarea(container);
      type(textarea, "/zzz");
      // Popup stays mounted to surface "No commands match" instead of
      // silently disappearing.
      expect(queryByTestId("slash-command-popup")).not.toBeNull();
      expect(getByText(/No commands match/i)).toBeInTheDocument();
      expect(queryByTestId("slash-item-mode:plan")).toBeNull();
    });

    it("Enter falls through to submit when popup is empty (no items to pick)", async () => {
      const onSubmit = vi.fn();
      const onModeActivate = vi.fn();
      const { container } = renderComposer({
        mode: "default",
        draft: "/zzz",
        onSubmit,
        onModeActivate,
      });
      const textarea = getTextarea(container);
      // Simulate the user being parked at "/zzz" with the empty-state
      // popup visible. Pressing Enter should *send* the message —
      // there's no item to activate.
      type(textarea, "/zzz");
      await waitFor(() => expect(listChatSlashCommandsMock).toHaveBeenCalled());
      await waitFor(() => expect(useProviderCommandsStore.getState().entries["claude\n/home/user"]?.loading).toBe(false));
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(onModeActivate).not.toHaveBeenCalled();
      expect(onSubmit).toHaveBeenCalled();
    });

    describe("subcommands", () => {
      const GOAL_COMMAND = {
        name: "goal",
        description: "Set a goal — keep working until the condition is met",
        argumentHint: "<condition>",
      };

      /** Keeps the draft in state so accepted rows feed back into the
       *  textarea the way the real parent does. */
      function renderWithDraft(props: Partial<ComposerProps> = {}) {
        const onDraftChange = vi.fn();
        function Harness() {
          const [draft, setDraft] = useState("");
          return (
            <TooltipProvider>
              <Composer
                {...baseProps()}
                {...props}
                draft={draft}
                onDraftChange={(next) => {
                  onDraftChange(next);
                  setDraft(next);
                }}
              />
            </TooltipProvider>
          );
        }
        return { ...render(<Harness />), onDraftChange };
      }

      async function openGoal(container: HTMLElement) {
        const textarea = getTextarea(container);
        type(textarea, "/goa");
        await waitFor(() =>
          expect(
            container.ownerDocument.querySelector(
              '[data-testid="slash-item-provider-command:goal"]',
            ),
          ).not.toBeNull(),
        );
        return textarea;
      }

      it("lists the goal subcommands in the argument slot and filters them", async () => {
        listChatSlashCommandsMock.mockResolvedValue([GOAL_COMMAND]);
        const { container, queryByTestId, getByTestId, getByText } =
          renderWithDraft({ hasActiveGoal: true });
        const textarea = await openGoal(container);

        type(textarea, "/goal ");
        expect(queryByTestId("slash-command-popup")).not.toBeNull();
        expect(
          getByTestId("slash-command-popup").querySelector("[cmdk-group-heading]"),
        ).toHaveTextContent("/goal");
        for (const name of ["resume", "clear", "status", "pause"]) {
          expect(queryByTestId(`slash-item-subcommand:goal:${name}`)).not.toBeNull();
        }
        expect(getByText("/goal resume")).toBeInTheDocument();

        type(textarea, "/goal RE");
        expect(queryByTestId("slash-item-subcommand:goal:resume")).not.toBeNull();
        expect(queryByTestId("slash-item-subcommand:goal:clear")).toBeNull();

        type(textarea, "/goal resume ");
        expect(queryByTestId("slash-command-popup")).toBeNull();
      });

      it("stays out of the way when the argument is goal text", async () => {
        listChatSlashCommandsMock.mockResolvedValue([GOAL_COMMAND]);
        const onSubmit = vi.fn();
        const { container, queryByTestId } = renderWithDraft({ onSubmit });
        const textarea = await openGoal(container);

        type(textarea, "/goal ship");
        expect(queryByTestId("slash-command-popup")).toBeNull();
        type(textarea, "/goal https://example.com/issue");
        expect(queryByTestId("slash-command-popup")).toBeNull();
        fireEvent.keyDown(textarea, { key: "Enter" });
        expect(onSubmit).toHaveBeenCalled();
      });

      it("offers no subcommands when the provider didn't advertise the command", () => {
        const { container, queryByTestId } = renderWithDraft();
        type(getTextarea(container), "/goal ");
        expect(queryByTestId("slash-command-popup")).toBeNull();
      });

      it("accepting /goal opens its subcommands; Enter accepts one without sending", async () => {
        listChatSlashCommandsMock.mockResolvedValue([GOAL_COMMAND]);
        const onSubmit = vi.fn();
        const { container, queryByTestId, onDraftChange } = renderWithDraft({
          onSubmit,
          hasActiveGoal: true,
        });
        const textarea = await openGoal(container);

        fireEvent.keyDown(textarea, { key: "Enter" });
        expect(onDraftChange).toHaveBeenLastCalledWith("/goal ");
        expect(queryByTestId("slash-command-popup")).not.toBeNull();
        expect(queryByTestId("slash-item-subcommand:goal:resume")).toHaveAttribute(
          "data-selected",
          "true",
        );

        fireEvent.keyDown(textarea, { key: "ArrowDown" });
        expect(queryByTestId("slash-item-subcommand:goal:clear")).toHaveAttribute(
          "data-selected",
          "true",
        );
        fireEvent.keyDown(textarea, { key: "ArrowUp" });
        fireEvent.keyDown(textarea, { key: "Enter" });
        expect(onDraftChange).toHaveBeenLastCalledWith("/goal resume ");
        expect(onSubmit).not.toHaveBeenCalled();
        expect(queryByTestId("slash-command-popup")).toBeNull();
      });

      it("Esc closes the subcommand list", async () => {
        listChatSlashCommandsMock.mockResolvedValue([GOAL_COMMAND]);
        const { container, queryByTestId } = renderWithDraft({
          hasActiveGoal: true,
        });
        const textarea = await openGoal(container);

        type(textarea, "/goal ");
        expect(queryByTestId("slash-command-popup")).not.toBeNull();
        fireEvent.keyDown(textarea, { key: "Escape" });
        expect(queryByTestId("slash-command-popup")).toBeNull();
      });

      it("offers no list without a standing goal; Enter sends", async () => {
        listChatSlashCommandsMock.mockResolvedValue([GOAL_COMMAND]);
        const onSubmit = vi.fn();
        const { container, queryByTestId, onDraftChange } = renderWithDraft({
          onSubmit,
        });
        const textarea = await openGoal(container);

        // Accepting /goal inserts the command but opens nothing.
        fireEvent.keyDown(textarea, { key: "Enter" });
        expect(onDraftChange).toHaveBeenLastCalledWith("/goal ");
        expect(onSubmit).not.toHaveBeenCalled();
        expect(queryByTestId("slash-command-popup")).toBeNull();
        expect(queryByTestId("slash-item-subcommand:goal:resume")).toBeNull();

        type(textarea, "/goal re");
        expect(queryByTestId("slash-command-popup")).toBeNull();

        type(textarea, "/goal ");
        fireEvent.keyDown(textarea, { key: "Enter" });
        expect(onSubmit).toHaveBeenCalled();
      });

      describe("argument ghost", () => {
        const COMPACT_COMMAND = {
          name: "compact",
          description: "Compact the conversation",
          argumentHint: "<optional summary instructions>",
        };

        it("hints the goal text after `/goal ` and vanishes on typing", async () => {
          listChatSlashCommandsMock.mockResolvedValue([GOAL_COMMAND]);
          const { container, queryByTestId } = renderWithDraft();
          const textarea = await openGoal(container);

          type(textarea, "/goal ");
          const ghost = queryByTestId("composer-argument-ghost");
          expect(ghost).toHaveTextContent("describe the goal to work toward");
          expect(ghost).toHaveAttribute("aria-hidden");
          expect(ghost?.closest("[data-testid='composer-highlight-mirror']"))
            .not.toBeNull();
          expect(textarea.value).toBe("/goal ");

          type(textarea, "/goal x");
          expect(queryByTestId("composer-argument-ghost")).toBeNull();
          type(textarea, "/goal");
          expect(queryByTestId("composer-argument-ghost")).toBeNull();
          type(textarea, "hi /goal ");
          expect(queryByTestId("composer-argument-ghost")).toBeNull();
          type(textarea, "/goal \nmore");
          expect(queryByTestId("composer-argument-ghost")).toBeNull();
        });

        it("points at the list while a goal stands", async () => {
          listChatSlashCommandsMock.mockResolvedValue([GOAL_COMMAND]);
          const { container, queryByTestId } = renderWithDraft({
            hasActiveGoal: true,
          });
          const textarea = await openGoal(container);

          type(textarea, "/goal ");
          expect(queryByTestId("composer-argument-ghost")).toHaveTextContent(
            "describe a new goal, or pick an option above",
          );
          expect(queryByTestId("slash-command-popup")).not.toBeNull();
        });

        it("shows a provider's cleaned hint, and nothing for unknown commands", async () => {
          listChatSlashCommandsMock.mockResolvedValue([
            GOAL_COMMAND,
            COMPACT_COMMAND,
          ]);
          const { container, queryByTestId } = renderWithDraft();
          const textarea = await openGoal(container);

          type(textarea, "/compact ");
          expect(queryByTestId("composer-argument-ghost")).toHaveTextContent(
            "optional summary instructions",
          );
          type(textarea, "/nope ");
          expect(queryByTestId("composer-argument-ghost")).toBeNull();
        });

        it("hides when the caret leaves the end", async () => {
          listChatSlashCommandsMock.mockResolvedValue([GOAL_COMMAND]);
          const { container, queryByTestId } = renderWithDraft();
          const textarea = await openGoal(container);

          type(textarea, "/goal ");
          expect(queryByTestId("composer-argument-ghost")).not.toBeNull();
          textarea.setSelectionRange(2, 2);
          fireEvent.select(textarea);
          expect(queryByTestId("composer-argument-ghost")).toBeNull();
        });
      });
    });
  });

  describe("Stage 8 — Shift+Tab mode cycling", () => {
    function getTextarea(container: HTMLElement) {
      return container.querySelector("textarea") as HTMLTextAreaElement;
    }

    it("cycles default → plan", () => {
      const onModeActivate = vi.fn();
      const onModeRemove = vi.fn();
      const { container } = renderComposer({
        mode: "default",
        onModeActivate,
        onModeRemove,
      });
      fireEvent.keyDown(getTextarea(container), { key: "Tab", shiftKey: true });
      expect(onModeActivate).toHaveBeenCalledWith("plan");
      expect(onModeRemove).not.toHaveBeenCalled();
    });

    it("cycles plan → ask", () => {
      const onModeActivate = vi.fn();
      const { container } = renderComposer({
        mode: "plan",
        onModeActivate,
      });
      fireEvent.keyDown(getTextarea(container), { key: "Tab", shiftKey: true });
      expect(onModeActivate).toHaveBeenCalledWith("ask");
    });

    it("cycles ask → debug", () => {
      const onModeActivate = vi.fn();
      const { container } = renderComposer({
        mode: "ask",
        onModeActivate,
      });
      fireEvent.keyDown(getTextarea(container), { key: "Tab", shiftKey: true });
      expect(onModeActivate).toHaveBeenCalledWith("debug");
    });

    it("cycles debug → default (calls onModeRemove, not onModeActivate)", () => {
      const onModeActivate = vi.fn();
      const onModeRemove = vi.fn();
      const { container } = renderComposer({
        mode: "debug",
        onModeActivate,
        onModeRemove,
      });
      fireEvent.keyDown(getTextarea(container), { key: "Tab", shiftKey: true });
      expect(onModeRemove).toHaveBeenCalled();
      expect(onModeActivate).not.toHaveBeenCalled();
    });

    it("skips unsupported Plan and Ask modes when cycling Grok", () => {
      const onModeActivate = vi.fn();
      const onModeRemove = vi.fn();
      const { container, rerender } = renderComposer({
        provider: "grok",
        mode: "default",
        onModeActivate,
        onModeRemove,
      });
      fireEvent.keyDown(getTextarea(container), { key: "Tab", shiftKey: true });
      expect(onModeActivate).toHaveBeenCalledWith("debug");

      rerender(
        <TooltipProvider>
          <Composer
            {...baseProps()}
            provider="grok"
            mode="debug"
            onModeActivate={onModeActivate}
            onModeRemove={onModeRemove}
          />
        </TooltipProvider>,
      );
      fireEvent.keyDown(getTextarea(container), { key: "Tab", shiftKey: true });
      expect(onModeRemove).toHaveBeenCalledTimes(1);
    });

    it("preventDefault is called on the keydown so native focus-tab nav doesn't run", () => {
      const { container } = renderComposer({ mode: "default" });
      const textarea = getTextarea(container);
      const event = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      textarea.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    });
  });

  describe("Stage 8 — submit flow regression", () => {
    function getTextarea(container: HTMLElement) {
      return container.querySelector("textarea") as HTMLTextAreaElement;
    }

    it("Enter still submits when popup is closed", () => {
      const onSubmit = vi.fn();
      const { container } = renderComposer({
        mode: "default",
        draft: "hello",
        onSubmit,
      });
      fireEvent.keyDown(getTextarea(container), { key: "Enter" });
      expect(onSubmit).toHaveBeenCalled();
    });

    it("Shift+Enter does NOT submit (newline path preserved)", () => {
      const onSubmit = vi.fn();
      const { container } = renderComposer({
        mode: "default",
        draft: "hello",
        onSubmit,
      });
      fireEvent.keyDown(getTextarea(container), {
        key: "Enter",
        shiftKey: true,
      });
      expect(onSubmit).not.toHaveBeenCalled();
    });
  });

  describe("@session: conversation handoff", () => {
    function getTextarea(container: HTMLElement) {
      return container.querySelector("textarea") as HTMLTextAreaElement;
    }

    it("lists scoped provider sessions and inserts the stable source token", async () => {
      const source = {
        thread_id: "source-thread-abc123",
        workspace_id: "workspace-1",
        cwd: "/home/user",
        provider: "codex",
        title: "Harden authentication",
        last_active_at: new Date().toISOString(),
        preview: "Implemented refresh token rotation and isolated one test.",
        message_count: 18,
      };
      listSessionMentionsMock.mockResolvedValue([source]);
      const onDraftChange = vi.fn();
      const onAttachSession = vi.fn();
      const { container, getByTestId, getByText } = renderComposer({
        draft: "@session:",
        workspaceId: "workspace-1",
        threadId: "current-thread",
        onDraftChange,
        onAttachSession,
      });
      const textarea = getTextarea(container);
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      fireEvent.select(textarea);

      await waitFor(() => {
        expect(listSessionMentionsMock).toHaveBeenCalledWith(
          "workspace-1",
          "/home/user",
          "current-thread",
          30,
        );
      });
      const row = await waitFor(() =>
        getByTestId("slash-item-session:source-thread-abc123"),
      );
      expect(getByText("Harden authentication")).toBeInTheDocument();
      expect(getByText(/Implemented refresh token rotation/)).toBeInTheDocument();
      expect(row).toHaveTextContent("Codex");
      expect(row).toHaveTextContent("just now");

      fireEvent.click(row);
      expect(onAttachSession).toHaveBeenCalledWith(source);
      expect(onDraftChange).toHaveBeenCalledWith(
        "@session:harden-authentication-abc123 ",
      );
    });

    it("explains why history is unavailable before a workspace exists", () => {
      const { container, getByText } = renderComposer({
        draft: "@session:",
        workspaceId: null,
      });
      const textarea = getTextarea(container);
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      fireEvent.select(textarea);
      expect(
        getByText("Choose an existing workspace before attaching a conversation."),
      ).toBeInTheDocument();
    });
  });

  describe("Continue-run chip (issue #154)", () => {
    const CHIP = "composer-continue-run-chip";

    it("renders when interrupted with nothing in flight and a handler wired", () => {
      const { getByTestId } = renderComposer({
        interrupted: true,
        onContinueRun: vi.fn(),
      });
      const chip = getByTestId(CHIP);
      expect(chip).toHaveTextContent("Continue run");
    });

    it("clicking the chip calls onContinueRun exactly once", () => {
      const onContinueRun = vi.fn();
      const { getByTestId } = renderComposer({
        interrupted: true,
        onContinueRun,
      });
      fireEvent.click(getByTestId(CHIP));
      expect(onContinueRun).toHaveBeenCalledTimes(1);
    });

    it("does not render while streaming (a live turn owns the composer)", () => {
      const { queryByTestId } = renderComposer({
        interrupted: true,
        streaming: true,
        onContinueRun: vi.fn(),
      });
      expect(queryByTestId(CHIP)).toBeNull();
    });

    it("does not render while the send RPC is in flight (sending)", () => {
      const { queryByTestId } = renderComposer({
        interrupted: true,
        sending: true,
        onContinueRun: vi.fn(),
      });
      expect(queryByTestId(CHIP)).toBeNull();
    });

    it("does not render without an onContinueRun handler", () => {
      const { queryByTestId } = renderComposer({ interrupted: true });
      expect(queryByTestId(CHIP)).toBeNull();
    });

    it("does not render when the thread is not interrupted", () => {
      const { queryByTestId } = renderComposer({
        interrupted: false,
        onContinueRun: vi.fn(),
      });
      expect(queryByTestId(CHIP)).toBeNull();
    });

    it("mounts the attachment strip when the chip is its only occupant", () => {
      // Default mode + no staged attachments would normally hide the whole
      // strip — the chip alone must be enough to mount it, and nothing
      // else (no attachment chips) should render inside.
      const { getByTestId } = renderComposer({
        interrupted: true,
        onContinueRun: vi.fn(),
        mode: "default",
        stagedAttachments: [],
      });
      const strip = getByTestId("composer-attachment-strip");
      const chip = getByTestId(CHIP);
      expect(strip).toContainElement(chip);
      // The chip is the strip's sole child.
      expect(strip.children).toHaveLength(1);
      expect(strip.firstElementChild).toBe(chip);
    });
  });
});
