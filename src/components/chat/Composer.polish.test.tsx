/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useState, type ComponentProps } from "react";

import { TooltipProvider } from "@/components/ui/tooltip";

vi.mock("@/tauri/commands", async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    listProjectFiles: vi.fn().mockResolvedValue([]),
    listProjectFolders: vi.fn().mockResolvedValue([]),
    listGithubIssuesByPath: vi.fn().mockResolvedValue([]),
    getGithubIssueByPath: vi.fn(),
    listSkills: vi.fn().mockResolvedValue([]),
  };
});

import { Composer } from "./Composer";
import type { Attachment } from "@/stores/agent-chat-store";

type ComposerProps = ComponentProps<typeof Composer>;

function baseProps(): ComposerProps {
  return {
    draft: "",
    cwd: "/repo",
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

function ControlledComposer(props: Partial<ComposerProps> = {}) {
  const [draft, setDraft] = useState(props.draft ?? "");
  const baseline = baseProps();
  return (
    <Composer
      {...baseline}
      {...props}
      draft={draft}
      onDraftChange={(next) => {
        setDraft(next);
        props.onDraftChange?.(next);
      }}
    />
  );
}

function renderControlled(props: Partial<ComposerProps> = {}) {
  return render(
    <TooltipProvider>
      <ControlledComposer {...props} />
    </TooltipProvider>,
  );
}

afterEach(() => cleanup());

let attachmentId = 0;
function fileAttachment(label = "Composer.tsx", overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: `file-${++attachmentId}`,
    kind: "file",
    ref: `/repo/${label}`,
    metadata: { label, lineCount: 100 },
    ...overrides,
  };
}

function prAttachment(num = 42, overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: `pr-${++attachmentId}`,
    kind: "pr",
    ref: `!${num}`,
    metadata: { label: `#${num} feat`, state: "open" },
    ...overrides,
  };
}

describe("Composer Stage 7 polish", () => {
  describe("focus treatment", () => {
    it("shows focus by darkening the box's line, with no lift or glow", () => {
      const { getByTestId } = renderControlled();
      const wrapper = getByTestId("composer-wrapper");

      expect(wrapper).toHaveClass("border", "border-line-strong", "bg-popover");
      expect(wrapper.className).toContain("focus-within:border-subtle-foreground");
      expect(wrapper.className).not.toContain("shadow-");
      expect(wrapper.className).not.toContain("focus-within:bg-");
    });
  });

  describe("drag-drop visual feedback", () => {
    it("shows the dragging state only for a Files drag, until a matching dragleave or drop", () => {
      const { getByTestId } = renderControlled();
      const wrapper = getByTestId("composer-wrapper");
      expect(wrapper.getAttribute("data-dragging")).toBeNull();
      // The drop target is the box's line turning to ink, never a colour.
      expect(wrapper.className).not.toContain("border-foreground ");

      // Non-Files drags (text selection) never trigger it.
      fireEvent.dragEnter(wrapper, { dataTransfer: { types: ["text/plain"] } });
      expect(wrapper.getAttribute("data-dragging")).toBeNull();

      fireEvent.dragEnter(wrapper, { dataTransfer: { types: ["Files"], files: [] } });
      expect(wrapper.getAttribute("data-dragging")).toBe("true");
      expect(wrapper.className.split(/\s+/)).toContain("border-foreground");
      fireEvent.dragLeave(wrapper, { dataTransfer: { types: ["Files"] } });
      expect(wrapper.getAttribute("data-dragging")).toBeNull();

      // A drop clears it even when no images are present.
      fireEvent.dragEnter(wrapper, { dataTransfer: { types: ["Files"] } });
      fireEvent.drop(wrapper, { dataTransfer: { types: ["Files"], files: [] } });
      expect(wrapper.getAttribute("data-dragging")).toBeNull();
    });
  });

  describe("attachment count warnings", () => {
    function manyFiles(count: number): Attachment[] {
      return Array.from({ length: count }, (_, i) =>
        fileAttachment(`f${i}.ts`),
      );
    }

    it.each([
      [5, null, null],
      [10, "composer-attachment-count-warning", "10 attachments"],
      [20, "composer-attachment-count-hardcap", "limit reached"],
    ] as const)("at %i attachments shows %s", (count, testId, copy) => {
      const { queryByTestId } = renderControlled({
        stagedAttachments: manyFiles(count),
      });
      for (const id of ["composer-attachment-count-warning", "composer-attachment-count-hardcap"]) {
        if (id === testId) expect(queryByTestId(id)!.textContent).toContain(copy);
        else expect(queryByTestId(id)).toBeNull();
      }
    });
  });

  describe("PR chip strip + expand wiring", () => {
    it("renders PR chips in the strip, with an expand button only when onToggleExpandPr is wired", () => {
      const { getByTestId, queryByTestId, unmount } = renderControlled({
        stagedAttachments: [prAttachment(42)],
      });
      expect(getByTestId("composer-attachment-strip").querySelector('[data-attachment-kind="pr"]')).not.toBeNull();
      expect(queryByTestId("attachment-chip-expand")).toBeNull();
      unmount();

      const onToggleExpandPr = vi.fn();
      const wired = renderControlled({
        stagedAttachments: [prAttachment(42, { id: "pr-fixed" })],
        onToggleExpandPr,
      });
      fireEvent.click(wired.getByTestId("attachment-chip-expand"));
      expect(onToggleExpandPr).toHaveBeenCalledWith("pr-fixed");
    });
  });

  it("only overlays the textarea when the draft has something to highlight", () => {
    const { getByRole, queryByTestId } = renderControlled({
      draft: "plain text",
      stagedAttachments: [fileAttachment()],
    });
    const input = getByRole("textbox");
    expect(queryByTestId("composer-highlight-mirror")).toBeNull();
    expect(input).not.toHaveClass("text-transparent");
    input.scrollTop = 42;
    fireEvent.change(input, { target: { value: "read @Composer.tsx" } });
    expect(queryByTestId("composer-highlight-mirror")?.scrollTop).toBe(42);
    expect(input).toHaveClass("text-transparent");
    fireEvent.change(input, { target: { value: "plain again" } });
    expect(queryByTestId("composer-highlight-mirror")).toBeNull();
    expect(input).not.toHaveClass("text-transparent");
  });

  // Long-prompt scroll bug (bug/chat-agent-empty companion fix).
  // The composer paints a transparent textarea on top of a colored
  // "mirror" div that owns the visible glyphs. Without the scroll-sync
  // wired up, the textarea would scroll its own (invisible) content
  // while the mirror stayed clipped at scrollTop=0 — the user saw a
  // working scrollbar that revealed nothing. The fix: textarea's
  // `onScroll` mirrors `scrollTop` onto the mirror so both layers
  // move together.
  describe("long-prompt scroll sync", () => {
    it("mirrors textarea scrollTop onto the highlight overlay on scroll", () => {
      const { getByTestId, container } = renderControlled({
        stagedAttachments: [fileAttachment()],
        draft: "@Composer.tsx " + "long\n".repeat(40),
      });
      const textarea = container.querySelector("textarea");
      const mirror = getByTestId("composer-highlight-mirror");
      if (!textarea) throw new Error("textarea missing from composer");
      // jsdom doesn't compute layout, so we set scrollTop manually and
      // dispatch the scroll event the browser would fire.
      textarea.scrollTop = 87;
      fireEvent.scroll(textarea);
      expect(mirror.scrollTop).toBe(87);
    });
  });
});
