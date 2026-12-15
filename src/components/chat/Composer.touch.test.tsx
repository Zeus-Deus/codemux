/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState, type ComponentProps } from "react";

import { TooltipProvider } from "@/components/ui/tooltip";
import { mockMobileLayout } from "@/components/mobile/test-layout";

const keyboard = vi.hoisted(() => ({ open: false }));
vi.mock("@/hooks/use-software-keyboard", () => ({
  softwareKeyboard: { subscribe: () => () => {}, getSnapshot: () => keyboard.open },
  useSoftwareKeyboardOpen: () => keyboard.open,
}));
vi.mock("@/tauri/commands", async (importActual) => ({
  ...((await importActual()) as Record<string, unknown>),
  listProjectFiles: vi.fn().mockResolvedValue([]),
  listProjectFolders: vi.fn().mockResolvedValue([]),
  listSkills: vi.fn().mockResolvedValue([]),
}));

import { Composer } from "./Composer";

type ComposerProps = ComponentProps<typeof Composer>;

function ControlledComposer(props: Partial<ComposerProps>) {
  const [draft, setDraft] = useState(props.draft ?? "");
  return (
    <Composer
      cwd="/repo"
      provider="claude"
      model={null}
      permissionMode={null}
      effort={null}
      contextWindow={null}
      activeModel={null}
      effortLabelMap={{}}
      permissionModes={null}
      ultrathinkInBodyText={false}
      streaming={false}
      sessionReady
      showProviderPicker={false}
      mode="default"
      onSubmit={vi.fn()}
      onStop={vi.fn()}
      onProviderModelChange={vi.fn()}
      onModelChange={vi.fn()}
      onPermissionModeChange={vi.fn()}
      onEffortChange={vi.fn()}
      onContextWindowChange={vi.fn()}
      onModeActivate={vi.fn()}
      onModeRemove={vi.fn()}
      {...props}
      draft={draft}
      onDraftChange={setDraft}
    />
  );
}

function renderComposer(props: Partial<ComposerProps> = {}) {
  render(
    <TooltipProvider>
      <ControlledComposer {...props} />
    </TooltipProvider>,
  );
  return screen.getByTestId("composer-wrapper").querySelector("textarea")!;
}

function stubPointer(coarse: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(pointer: coarse)" ? coarse : false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
}

afterEach(() => {
  cleanup();
  keyboard.open = false;
  vi.unstubAllGlobals();
});

describe("Composer on a touch keyboard", () => {
  it("counts a batch of photos, exposes failures, and keeps each removal in the sheet", () => {
    mockMobileLayout();
    const onRemoveAttachment = vi.fn();
    const photo = (name: string, error?: string) => ({
      id: name,
      ref: `image:${name}`,
      kind: "image" as const,
      metadata: { label: name, error },
    });
    const images = [photo("a.png"), photo("b.png", "Transfer interrupted")];
    renderComposer({ stagedAttachments: images, onRemoveAttachment });
    fireEvent.click(screen.getByRole("button", { name: "Review 2 images, 1 failed" }));
    expect(screen.getByRole("dialog", { name: "Attachments" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Attachment error for b.png" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Remove b.png" }));
    expect(onRemoveAttachment).toHaveBeenCalledExactlyOnceWith("b.png");
    expect(screen.getByRole("button", { name: "Remove a.png" })).toBeVisible();
  });

  it.each([{ isLoading: true }, { error: "Couldn’t read this photo" }])(
    "keeps the text and blocks submission if a selected photo is unavailable (%o)",
    (metadata) => {
      mockMobileLayout();
      const onSubmit = vi.fn();
      const onRemoveAttachment = vi.fn();
      const textarea = renderComposer({
        draft: "Review this screenshot",
        onSubmit,
        onRemoveAttachment,
        stagedAttachments: [{
          id: "phone",
          ref: "image:phone",
          kind: "image",
          metadata: { label: "Screenshot.png", ...metadata },
        }],
      });
      expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
      fireEvent.keyDown(textarea, { key: "Enter" });
      expect(onSubmit).not.toHaveBeenCalled();
      expect(textarea).toHaveValue("Review this screenshot");
      fireEvent.click(screen.getByRole("button", { name: "Remove Screenshot.png" }));
      expect(onRemoveAttachment).toHaveBeenCalledExactlyOnceWith("phone");
    },
  );

  it("offers Save and Cancel while editing a queued message on a phone, even during a run", () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const onCancelQueueEdit = vi.fn();
    const onSubmit = vi.fn();
    const textarea = renderComposer({ draft: "revise", streaming: true, onSubmit, onCancelQueueEdit });
    textarea.focus();
    expect(screen.queryByRole("button", { name: /^(Stop|Send|Queue message)$/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save queued message" }));
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(document.activeElement).not.toBe(textarea);
    fireEvent.click(screen.getByRole("button", { name: "Cancel editing queued message" }));
    expect(onCancelQueueEdit).toHaveBeenCalledOnce();
  });

  it("lets Enter write a newline while the on-screen keyboard is up", () => {
    keyboard.open = true;
    const onSubmit = vi.fn();
    const textarea = renderComposer({ draft: "hello", onSubmit });
    // Not cancelled: the browser inserts the newline itself.
    expect(fireEvent.keyDown(textarea, { key: "Enter" })).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("sends from the send button and closes the keyboard", () => {
    keyboard.open = true;
    const onSubmit = vi.fn();
    const textarea = renderComposer({ draft: "hello", onSubmit });
    textarea.focus();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(textarea);
  });

  it("keeps Enter-to-send and focus when no on-screen keyboard is up", () => {
    const onSubmit = vi.fn();
    const textarea = renderComposer({ draft: "hello", onSubmit });
    textarea.focus();
    expect(fireEvent.keyDown(textarea, { key: "Enter" })).toBe(false);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(textarea);
  });

  it("does not raise the keyboard by focusing on mount on a touch screen", () => {
    stubPointer(true);
    const textarea = renderComposer({ focusOnMount: true });
    expect(document.activeElement).not.toBe(textarea);
  });

  it("still carries focus on mount with a fine pointer", () => {
    stubPointer(false);
    const textarea = renderComposer({ focusOnMount: true });
    expect(document.activeElement).toBe(textarea);
  });
});
