/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState, type ComponentProps } from "react";

import { TooltipProvider } from "@/components/ui/tooltip";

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
