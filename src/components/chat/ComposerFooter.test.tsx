/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, it, expect, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";

import { geometryFingerprint } from "@/lib/geometry-fingerprint";
import { TooltipProvider } from "@/components/ui/tooltip";

vi.mock("./pickers/MultiProviderModelPicker", () => ({
  MultiProviderModelPicker: ({
    onProviderModelChange,
    disabled,
  }: {
    onProviderModelChange: (provider: "codex", model: string) => void;
    disabled?: boolean;
  }) => (
    <button
      data-testid="multi-provider-picker-stub"
      onClick={() => onProviderModelChange("codex", "gpt-5.4")}
      disabled={disabled}
    />
  ),
}));

import { ComposerFooter } from "./ComposerFooter";

type FooterProps = ComponentProps<typeof ComposerFooter>;

afterEach(() => cleanup());

function baseProps(): FooterProps {
  return {
    provider: "claude",
    model: null,
    permissionMode: "bypassPermissions",
    effort: null,
    contextWindow: null,
    activeModel: null,
    effortLabelMap: {},
    permissionModes: [
      {
        value: "bypassPermissions",
        label: "Full access",
        description: "",
        is_default: true,
      },
      {
        value: "default",
        label: "Supervised",
        description: "",
        is_default: false,
      },
    ],
    ultrathinkInBodyText: false,
    streaming: false,
    canSubmit: true,
    showProviderPicker: false,
    mode: "default",
    onProviderModelChange: vi.fn(),
    onModelChange: vi.fn(),
    onPermissionModeChange: vi.fn(),
    onEffortChange: vi.fn(),
    onContextWindowChange: vi.fn(),
    onSubmit: vi.fn(),
    onStop: vi.fn(),
    controlsDisabled: false,
  };
}

function renderFooter(props: Partial<FooterProps> = {}) {
  return render(
    <TooltipProvider>
      <ComposerFooter {...baseProps()} {...props} />
    </TooltipProvider>,
  );
}

describe("ComposerFooter — Stage 3 refactor (unified + popup)", () => {
  it("sends in the background on Ctrl-click and normally on plain click", () => {
    const onSubmit = vi.fn();
    const onBackgroundSubmit = vi.fn();
    renderFooter({ onSubmit, onBackgroundSubmit });
    const send = screen.getByRole("button", { name: "Send" });
    fireEvent.click(send, { ctrlKey: true });
    expect(onBackgroundSubmit).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(send);
    expect(onSubmit).toHaveBeenCalledOnce();
    fireEvent.click(send, { altKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onBackgroundSubmit).toHaveBeenCalledOnce();
    fireEvent.focus(send);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Ctrl-click");
  });

  it("renders neither the legacy '+ Mode' dropdown nor the mode tab (it sits on the card's top edge)", () => {
    // The Stage 3 refactor moved mode selection into the unified `+`
    // popup; this guards against the dropdown creeping back.
    renderFooter({ mode: "plan" });
    expect(screen.queryByRole("button", { name: /Activate mode/i })).toBeNull();
    expect(screen.queryByRole("status", { name: /Plan mode active/i })).toBeNull();
  });

  it("draws + as a quiet, unfilled 26px square beside the 28px ink-filled send", () => {
    renderFooter({ onAttachClick: vi.fn() });
    const attach = screen.getByTestId("composer-attach-button");
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).not.toBeDisabled();
    expect(geometryFingerprint(attach)).not.toBe("");
    expect(attach).toHaveClass("size-6.5", "rounded-sm");
    // A ghost control, with no resting fill.
    expect(attach.className.split(/\s+/).some((c) => c.startsWith("bg-"))).toBe(false);
    expect(send).toHaveClass("size-7", "rounded-control", "bg-foreground", "text-background");
  });

  it("leads with + and the session settings and closes with send, around a flexible gap", () => {
    renderFooter({ onAttachClick: vi.fn(), gap: <span>gap text</span> });
    const row = screen.getByTestId("composer-controls-row");
    const gap = screen.getByTestId("composer-gap");
    const attach = screen.getByTestId("composer-attach-button");
    const send = screen.getByRole("button", { name: "Send" });
    expect(gap.className).toContain("flex-1");
    expect(gap).toHaveTextContent("gap text");
    expect(row.firstElementChild).toBe(attach);
    expect(attach.nextElementSibling).toContainElement(
      screen.getByRole("button", { name: /Full access/i }),
    );
    expect(attach.nextElementSibling?.nextElementSibling).toBe(gap);
    expect(gap.nextElementSibling).toContainElement(send);
  });

  it("width ladder: access goes icon-only, then leaves the row", () => {
    const { rerender } = renderFooter({ accessIconOnly: true });
    const access = screen.getByRole("button", { name: /Access: Full access/i });
    expect(access).not.toHaveTextContent("Full access");

    rerender(
      <TooltipProvider>
        <ComposerFooter {...baseProps()} configInMenu />
      </TooltipProvider>,
    );
    expect(screen.queryByRole("button", { name: /Full access/i })).toBeNull();
  });

  it("the + button is hidden when onAttachClick is omitted (back-compat)", () => {
    renderFooter();
    expect(screen.queryByTestId("composer-attach-button")).toBeNull();
  });

  // Plan / Ask / Debug commandeer permission mode at the SDK boundary; the
  // picker stays on-screen for discoverability but can't override the pill.
  it.each([
    ["default", false],
    ["plan", true],
  ] as const)("PermissionModePicker in %s mode is visible, disabled=%s", (mode, disabled) => {
    renderFooter({ mode });
    const picker = screen.getByRole("button", { name: /Full access/i });
    if (disabled) expect(picker).toBeDisabled();
    else expect(picker).not.toBeDisabled();
  });

  it("the Stop button replaces Send while streaming, taking the send slot's ink fill", () => {
    // Send and stop are the one primary action of the toolbar; the square
    // glyph, not a colour, says it stops.
    renderFooter({ streaming: true });
    const stop = screen.getByRole("button", { name: "Stop" });
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(stop).toHaveClass("size-7", "rounded-control", "bg-foreground");
    expect(stop.className).not.toContain("bg-destructive");
  });

  it("controlsDisabled disables the + button", () => {
    renderFooter({ controlsDisabled: true, onAttachClick: vi.fn() });
    const attach = screen.getByTestId("composer-attach-button");
    expect(attach).toBeDisabled();
  });

  it("can freeze configuration without disabling queued-turn attachments", () => {
    renderFooter({
      showProviderPicker: true,
      configurationDisabled: true,
      onAttachClick: vi.fn(),
    });

    expect(screen.getByTestId("multi-provider-picker-stub")).toBeDisabled();
    expect(screen.getByRole("button", { name: /Full access/i })).toBeDisabled();
    expect(screen.getByTestId("composer-attach-button")).not.toBeDisabled();
  });

  it("forwards a cross-provider model pick as one atomic selection", () => {
    const onProviderModelChange = vi.fn();
    const onModelChange = vi.fn();
    renderFooter({
      showProviderPicker: true,
      onProviderModelChange,
      onModelChange,
    });

    fireEvent.click(screen.getByTestId("multi-provider-picker-stub"));

    expect(onProviderModelChange).toHaveBeenCalledWith("codex", "gpt-5.4");
    expect(onModelChange).not.toHaveBeenCalled();
  });
});

describe("ComposerFooter — nearly-full context warning", () => {
  it.each([
    // Back-compat: every pre-existing call site omits these props.
    ["no usage snapshot", {}],
    ["usage explicitly null", { contextUsage: null }],
    // The details card carries the meter while the window has room.
    ["a window with room", { contextUsage: { used_tokens: 44_000, max_tokens: 200_000 } }],
  ] as const)("renders no warning with %s", (_name, props) => {
    renderFooter(props);
    expect(screen.queryByTestId("context-usage-trigger")).toBeNull();
  });

  it("warns at the gap's trailing edge, outside the pinned right cluster", () => {
    renderFooter({
      contextUsage: { used_tokens: 188_000, max_tokens: 200_000 },
    });
    const warning = screen.getByTestId("context-usage-trigger");
    const gap = screen.getByTestId("composer-gap");
    const send = screen.getByRole("button", { name: "Send" });
    expect(warning).toHaveAttribute("aria-label", "Context window 94% used");
    expect(warning).toHaveTextContent("Context 94% full");
    // Inside the gap, so showing / hiding it never moves the controls.
    expect(gap.contains(warning)).toBe(true);
    expect(gap.contains(send)).toBe(false);
  });

  it("stays out of the right cluster while streaming", () => {
    renderFooter({
      streaming: true,
      contextUsage: { used_tokens: 188_000, max_tokens: 200_000 },
    });
    const warning = screen.getByTestId("context-usage-trigger");
    const stop = screen.getByRole("button", { name: "Stop" });
    expect(screen.getByTestId("composer-gap").contains(warning)).toBe(true);
    expect(stop.parentElement?.contains(warning)).toBe(false);
  });

  it("uses the capability seed when the snapshot has no window", () => {
    renderFooter({
      contextUsage: { used_tokens: 188_000 },
      contextUsageSeedMaxTokens: 200_000,
    });
    expect(screen.getByTestId("context-usage-trigger")).toHaveAttribute(
      "aria-label",
      "Context window 94% used",
    );
  });

  it("forwards the provider label into the compaction note", () => {
    renderFooter({
      contextUsage: { used_tokens: 188_000, max_tokens: 200_000, compacts_automatically: true },
      contextUsageProviderLabel: "Claude",
    });
    fireEvent.click(screen.getByTestId("context-usage-trigger"));
    expect(
      screen.getByText(/Claude automatically compacts its context when needed/),
    ).toBeInTheDocument();
  });
});

describe("message delivery while working", () => {
  it("swaps Stop for the Queue button once there is a draft — never both", () => {
    const onSubmit = vi.fn();
    renderFooter({ streaming: true, onDeliveryChange: vi.fn(), onSubmit });
    expect(screen.getByRole("button", { name: "Message delivery: Queue" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Queue message" }));
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });
  it("shows only Stop while working with an empty draft", () => {
    renderFooter({ streaming: true, canSubmit: false, hasDraft: false, onDeliveryChange: vi.fn() });
    expect(screen.queryByRole("button", { name: "Queue message" })).toBeNull();
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
  });
  it("keeps the send slot (disabled) when a draft exists but can't be sent yet", () => {
    renderFooter({ streaming: true, canSubmit: false, hasDraft: true, onDeliveryChange: vi.fn() });
    expect(screen.getByRole("button", { name: "Queue message" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });
  it("offers an explicit interruption separately from safe steering", () => {
    renderFooter({ streaming: true, delivery: "interrupt", onDeliveryChange: vi.fn() });
    expect(screen.getByRole("button", { name: "Interrupt and send" })).toBeInTheDocument();
  });
});

describe("provider steering capability", () => {
  it("explains why safe steering is disabled without hiding queue or interruption", () => {
    renderFooter({ streaming: true, supportsSteering: false, onDeliveryChange: vi.fn() });
    fireEvent.click(screen.getByRole("button", { name: "Message delivery: Queue" }));
    expect(screen.getByRole("option", { name: /Steer \/steer/ })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText(/Safe steering is unavailable for this provider/)).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /^Interrupt and send/ })).not.toHaveAttribute("aria-disabled", "true");
  });
});
