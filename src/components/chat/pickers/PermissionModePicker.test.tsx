/// <reference types="@testing-library/jest-dom/vitest" />
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { PermissionModeOption } from "@/tauri/types";
import { PermissionModePicker } from "./PermissionModePicker";

afterEach(() => cleanup());

const CLAUDE_MODES: PermissionModeOption[] = [
  {
    value: "default",
    label: "Supervised",
    description: "Ask before commands and file changes.",
    is_default: false,
  },
  {
    value: "acceptEdits",
    label: "Auto-accept edits",
    description: "Auto-approve edits, ask before other actions.",
    is_default: false,
  },
  {
    value: "bypassPermissions",
    label: "Full access",
    description: "Allow commands and edits without prompts.",
    is_default: true,
  },
];

const CODEX_MODES: PermissionModeOption[] = [
  {
    value: "read-only",
    label: "Read only",
    description: "Allow reads, block writes and commands.",
    is_default: false,
  },
  {
    value: "workspace-write",
    label: "Workspace write",
    description: "Allow edits within the workspace, block commands.",
    is_default: false,
  },
  {
    value: "danger-full-access",
    label: "Full access",
    description: "Allow commands and edits without prompts.",
    is_default: true,
  },
];

function renderPicker(
  overrides: Partial<Parameters<typeof PermissionModePicker>[0]> = {},
) {
  const onChange = vi.fn();
  const utils = render(
    <TooltipProvider>
      <PermissionModePicker
        modes={CLAUDE_MODES}
        value={null}
        onChange={onChange}
        {...overrides}
      />
    </TooltipProvider>,
  );
  const trigger = utils.container.querySelector("button") as HTMLElement | null;
  return { ...utils, trigger, onChange };
}

describe("PermissionModePicker — render", () => {
  it.each([
    ["modes are null (capabilities unavailable)", null],
    ["modes is an empty array (provider has no permission concept)", []],
  ])("hides when %s", (_name, modes) => {
    const { container } = renderPicker({ modes });
    expect(container.querySelector("button")).toBeNull();
  });

  it.each([
    ["the Claude default", CLAUDE_MODES, null, "Full access"],
    ["the Codex default", CODEX_MODES, null, "Full access"],
    ["a supported value", CLAUDE_MODES, "acceptEdits", "Auto-accept edits"],
    ["the default for an unknown value", CLAUDE_MODES, "not-a-mode", "Full access"],
  ] as const)("trigger shows %s", (_name, modes, value, label) => {
    const { trigger, container } = renderPicker({ modes, value });
    expect(trigger!.textContent).toContain(label);
    // CommandInput was removed: no search box.
    expect(container.querySelector("input[placeholder*='Search']")).toBeNull();
  });
});

describe("PermissionModePicker — interaction", () => {
  it("names its chooser by what it sets and lists every mode", async () => {
    const user = userEvent.setup();
    const { trigger } = renderPicker({ modes: CLAUDE_MODES });
    await user.click(trigger!);
    expect(await screen.findByRole("dialog", { name: "Access permissions" })).toBeInTheDocument();
    const options = await screen.findAllByRole("option");
    expect(options.length).toBe(CLAUDE_MODES.length);
    const labels = options.map((el) => el.textContent ?? "");
    for (const m of CLAUDE_MODES) {
      expect(labels.some((t) => t.includes(m.label))).toBe(true);
    }
  });

  it("opens on a new composer command signal without changing permissions", async () => {
    const onChange = vi.fn();
    const view = (signal: number) => (
      <TooltipProvider>
        <PermissionModePicker modes={CODEX_MODES} value={null} onChange={onChange} openSignal={signal} />
      </TooltipProvider>
    );
    const { rerender } = render(view(0));
    expect(screen.queryByRole("option")).toBeNull();
    rerender(view(1));
    expect((await screen.findAllByRole("option")).length).toBe(CODEX_MODES.length);
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each([
    [CLAUDE_MODES, "Supervised", "default"],
    [CODEX_MODES, "Read only", "read-only"],
  ] as const)("clicking a row calls onChange with the mode's value (%#)", async (modes, label, value) => {
    const user = userEvent.setup();
    const { trigger, onChange } = renderPicker({ modes });
    await user.click(trigger!);
    await user.click(await screen.findByText(label));
    expect(onChange).toHaveBeenCalledWith(value);
  });

  it.each([
    ["the current mode", "acceptEdits", "Auto-accept edits"],
    ["the default mode when none is set", null, "Full access"],
  ] as const)("starts the keyboard highlight on %s", async (_name, value, label) => {
    const user = userEvent.setup();
    const { trigger } = renderPicker({ modes: CLAUDE_MODES, value });
    await user.click(trigger!);
    const highlighted = await screen.findByRole("option", { selected: true });
    expect(highlighted).toHaveTextContent(label);
  });

  it("arrow keys navigate + Enter selects after popover open", async () => {
    const user = userEvent.setup();
    // Open on the first row so ArrowDown has somewhere to move (the list
    // does not loop, so it would be a no-op from the last row).
    const { trigger, onChange } = renderPicker({
      modes: CLAUDE_MODES,
      value: "default",
    });
    await user.click(trigger!);
    await screen.findAllByRole("option");
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("acceptEdits");
  });
});
