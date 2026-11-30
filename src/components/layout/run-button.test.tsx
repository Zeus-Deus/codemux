/// <reference types="@testing-library/jest-dom/vitest" />
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, cleanup, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mockGetProjectScripts = vi.fn();
const mockGetWorkspaceConfig = vi.fn();
const mockRunProjectDevCommand = vi.fn().mockResolvedValue(undefined);
const mockSetProjectRunScript = vi.fn().mockResolvedValue(undefined);
const mockDetectRunCandidates = vi.fn();

afterEach(() => { delete (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__; });

vi.mock("@/tauri/commands", () => ({
  getProjectScripts: (...args: unknown[]) => mockGetProjectScripts(...args),
  getWorkspaceConfig: (...args: unknown[]) => mockGetWorkspaceConfig(...args),
  runProjectDevCommand: (...args: unknown[]) => mockRunProjectDevCommand(...args),
  setProjectRunScript: (...args: unknown[]) => mockSetProjectRunScript(...args),
  detectRunCandidates: (...args: unknown[]) => mockDetectRunCandidates(...args),
}));

const mockSetShowSettings = vi.fn();
let mockShowSettings = false;

vi.mock("@/stores/ui-store", () => ({
  useUIStore: Object.assign(
    vi.fn((selector: (s: Record<string, unknown>) => unknown) => {
      const state = {
        showSettings: mockShowSettings,
        setShowSettings: mockSetShowSettings,
      };
      return selector(state);
    }),
    {
      getState: () => ({
        setShowSettings: mockSetShowSettings,
      }),
    },
  ),
}));

let mockActiveWorkspace: Record<string, unknown> | null = null;

// RunButton was refactored to use the focused primitive selector
// `useActiveWorkspaceProjectRoot` so it doesn't subscribe to the full
// workspace ref (which churns on every backend tick). The mock has to
// expose that hook now; we still keep `useActiveWorkspace` exported in
// case other test paths reach for it.
vi.mock("@/stores/app-store", () => ({
  useActiveWorkspace: () => mockActiveWorkspace,
  useActiveWorkspaceProjectRoot: () =>
    (mockActiveWorkspace?.project_root as string | undefined) ?? null,
}));

import { TooltipProvider } from "@/components/ui/tooltip";
import { useSyncedSettingsStore } from "@/stores/synced-settings-store";
import { RunButton } from "./run-button";

function flushPromises() {
  return act(() => new Promise((r) => setTimeout(r, 0)));
}

function renderRunButton(workspaceId = "ws-1") {
  return render(
    <TooltipProvider>
      <RunButton workspaceId={workspaceId} />
    </TooltipProvider>,
  );
}

function renderTitlebarRunButton(workspaceId = "ws-1") {
  return render(
    <TooltipProvider>
      <RunButton workspaceId={workspaceId} variant="titlebar" />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  mockGetProjectScripts.mockResolvedValue(null);
  mockGetWorkspaceConfig.mockResolvedValue(null);
  mockSetProjectRunScript.mockResolvedValue(undefined);
  mockDetectRunCandidates.mockResolvedValue([
    { command: "pnpm run dev", source: "package.json" },
    { command: "cargo run", source: "Cargo.toml" },
  ]);
  mockShowSettings = false;
  mockActiveWorkspace = {
    workspace_id: "ws-1",
    project_root: "/home/user/myapp",
  };
});

describe("RunButton", () => {
  it('shows "Set Run" when no run command configured', async () => {
    renderRunButton();
    await flushPromises();
    expect(screen.getByText("Set Run")).toBeInTheDocument();
  });

  it('shows "Run" when run command is configured via DB', async () => {
    mockGetProjectScripts.mockResolvedValue({
      setup: [],
      teardown: [],
      run: "npm run dev",
    });
    renderRunButton();
    await flushPromises();
    expect(screen.getByText("Run")).toBeInTheDocument();
  });

  it('shows "Run" when run command is configured via file config', async () => {
    mockGetWorkspaceConfig.mockResolvedValue({
      setup: [],
      teardown: [],
      run: "yarn dev",
    });
    renderRunButton();
    await flushPromises();
    expect(screen.getByText("Run")).toBeInTheDocument();
  });

  it("file config takes precedence over DB scripts", async () => {
    mockGetWorkspaceConfig.mockResolvedValue({
      setup: [],
      teardown: [],
      run: "file-cmd",
    });
    mockGetProjectScripts.mockResolvedValue({
      setup: [],
      teardown: [],
      run: "db-cmd",
    });
    renderRunButton();
    await flushPromises();
    // Should show "Run" (configured), and the file command in the dropdown
    expect(screen.getByText("Run")).toBeInTheDocument();
  });

  it('click "Set Run" opens settings to projects section', async () => {
    renderRunButton();
    await flushPromises();
    await userEvent.click(screen.getByText("Set Run"));
    expect(mockSetShowSettings).toHaveBeenCalledWith(true, "projects");
  });

  it('click "Run" calls runProjectDevCommand', async () => {
    mockGetProjectScripts.mockResolvedValue({
      setup: [],
      teardown: [],
      run: "npm run dev",
    });
    renderRunButton();
    await flushPromises();
    await userEvent.click(screen.getByText("Run"));
    expect(mockRunProjectDevCommand).toHaveBeenCalledWith("ws-1");
  });

  it("shows shortcut badge", async () => {
    renderRunButton();
    await flushPromises();
    expect(screen.getByText("Ctrl+Shift+G")).toBeInTheDocument();
  });

  it("legacy default renders the standalone gear button that opens configure", async () => {
    const { container } = renderRunButton();
    await flushPromises();
    // Original shape: ghost Run/Set Run button + a second, standalone gear
    // Button, and no split-caret.
    const buttons = container.querySelectorAll("button");
    expect(buttons).toHaveLength(2);
    // The gear is icon-only, so its name has to come from aria-label: a
    // tooltip does not name a control.
    expect(buttons[1]).toHaveAccessibleName(
      /^(Edit|Configure) run command$/,
    );
    await userEvent.click(buttons[1]);
    expect(mockSetShowSettings).toHaveBeenCalledWith(true, "projects");
  });

  it('falls back to "Set Run" when no project root', async () => {
    mockActiveWorkspace = {
      workspace_id: "ws-1",
      project_root: null,
    };
    renderRunButton();
    await flushPromises();
    expect(screen.getByText("Set Run")).toBeInTheDocument();
  });

  it("treats empty/whitespace run command as unconfigured", async () => {
    mockGetProjectScripts.mockResolvedValue({
      setup: [],
      teardown: [],
      run: "   ",
    });
    renderRunButton();
    await flushPromises();
    expect(screen.getByText("Set Run")).toBeInTheDocument();
  });
});

// Title bar icon (`variant="titlebar"`).
// The legacy default above stays byte-identical for the flag-off PresetBar.
describe("RunButton — titlebar variant", () => {
  it("offers desktop configuration instead of unsupported saves on a remote client", async () => {
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ = true;
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.click(screen.getByRole("button", { name: "Set run command" }));
    expect(await screen.findByText("Configure this project's run command in the desktop app.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Run command")).toBeNull();
    expect(mockDetectRunCandidates).not.toHaveBeenCalled();
    expect(mockSetProjectRunScript).not.toHaveBeenCalled();
    expect(mockRunProjectDevCommand).not.toHaveBeenCalled();
  });

  it("runs an already configured command on a remote client", async () => {
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ = true;
    mockGetProjectScripts.mockResolvedValue({ setup: [], teardown: [], run: "npm run dev" });
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(mockRunProjectDevCommand).toHaveBeenCalledWith("ws-1");
    expect(mockSetProjectRunScript).not.toHaveBeenCalled();
  });

  it('main segment shows "Set run command" and opens the popover with detected commands', async () => {
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.click(screen.getByRole("button", { name: "Set run command" }));
    expect(await screen.findByText("pnpm run dev")).toBeInTheDocument();
    expect(screen.getByText("Cargo.toml")).toBeInTheDocument();
    expect(mockDetectRunCandidates).toHaveBeenCalledWith("/home/user/myapp");
    // Stays in the workspace instead of jumping to full-screen Settings.
    expect(mockSetShowSettings).not.toHaveBeenCalled();
    expect(mockRunProjectDevCommand).not.toHaveBeenCalled();
  });

  it('main segment shows "Run" and runs the dev command when configured', async () => {
    mockGetProjectScripts.mockResolvedValue({
      setup: [],
      teardown: [],
      run: "npm run dev",
    });
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(mockRunProjectDevCommand).toHaveBeenCalledWith("ws-1");
  });

  it("caret segment opens the popover even when a run command is set", async () => {
    mockGetProjectScripts.mockResolvedValue({
      setup: [],
      teardown: [],
      run: "npm run dev",
    });
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.click(
      screen.getByRole("button", { name: "Configure run command" }),
    );
    // The field starts from the current command so it can be edited.
    expect(await screen.findByLabelText("Run command")).toHaveValue("npm run dev");
    expect(mockSetShowSettings).not.toHaveBeenCalled();
    // Caret never runs the command — only the main segment does.
    expect(mockRunProjectDevCommand).not.toHaveBeenCalled();
  });

  it("picking a detected command saves only the Run field and runs it", async () => {
    mockGetProjectScripts.mockResolvedValue({
      setup: ["pnpm install"],
      teardown: [],
      run: null,
      worktree_includes: [".env"],
    });
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.click(screen.getByRole("button", { name: "Set run command" }));
    await userEvent.click(await screen.findByRole("button", { name: /pnpm run dev/ }));
    expect(mockSetProjectRunScript).toHaveBeenCalledWith("/home/user/myapp", "pnpm run dev");
    expect(mockRunProjectDevCommand).toHaveBeenCalledWith("ws-1");
    await waitFor(() => expect(screen.getByRole("button", { name: "Run" })).toBeInTheDocument());
    expect(screen.queryByLabelText("Run command")).toBeNull();
  });

  it("a typed command is saved and run on Enter", async () => {
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.click(screen.getByRole("button", { name: "Set run command" }));
    await userEvent.type(await screen.findByLabelText("Run command"), "just serve{Enter}");
    expect(mockSetProjectRunScript).toHaveBeenCalledWith("/home/user/myapp", "just serve");
    expect(mockRunProjectDevCommand).toHaveBeenCalledWith("ws-1");
  });

  it("keeps the popover open and shows the error when saving fails", async () => {
    mockSetProjectRunScript.mockRejectedValue("database is locked");
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.click(screen.getByRole("button", { name: "Set run command" }));
    await userEvent.click(await screen.findByRole("button", { name: /cargo run/ }));
    expect(await screen.findByText("database is locked")).toBeInTheDocument();
    expect(mockRunProjectDevCommand).not.toHaveBeenCalled();
  });

  it("does not run when the saved scripts need local review", async () => {
    const message = "Review saved project scripts in Settings before changing the Run command.";
    mockSetProjectRunScript.mockRejectedValue(message);
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.click(screen.getByRole("button", { name: "Set run command" }));
    await userEvent.click(await screen.findByRole("button", { name: /cargo run/ }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(mockRunProjectDevCommand).not.toHaveBeenCalled();
  });

  it("marks the saved command in the detected list", async () => {
    mockGetProjectScripts.mockResolvedValue({
      setup: [],
      teardown: [],
      run: "cargo run",
      worktree_includes: [],
    });
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.click(
      screen.getByRole("button", { name: "Configure run command" }),
    );
    const saved = await screen.findByRole("button", { name: /cargo run/ });
    expect(saved).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("button", { name: /pnpm run dev/ })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("focuses the field with the caret after the command, without selecting it", async () => {
    mockGetProjectScripts.mockResolvedValue({
      setup: [],
      teardown: [],
      run: "npm run dev",
      worktree_includes: [],
    });
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.click(
      screen.getByRole("button", { name: "Configure run command" }),
    );
    const input = (await screen.findByLabelText("Run command")) as HTMLInputElement;
    await flushPromises();
    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe("npm run dev".length);
    expect(input.selectionEnd).toBe("npm run dev".length);
  });

  it("does not return focus to the caret after a pointer pick", async () => {
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.click(screen.getByRole("button", { name: "Set run command" }));
    await userEvent.click(await screen.findByRole("button", { name: /pnpm run dev/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Run" })).toBeInTheDocument());
    // Focusing the caret would pop its tooltip right after the pick.
    expect(
      screen.getByRole("button", { name: "Configure run command" }),
    ).not.toHaveFocus();
  });

  it("returns focus to the caret after a keyboard pick", async () => {
    renderTitlebarRunButton();
    await flushPromises();
    const caret = screen.getByRole("button", { name: "Configure run command" });
    await userEvent.click(caret);
    await screen.findByRole("button", { name: /cargo run/ });
    await flushPromises();
    // From the field, Shift+Tab reaches the last detected command.
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(screen.getByRole("button", { name: /cargo run/ })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("button", { name: "Run" })).toBeInTheDocument());
    expect(mockSetProjectRunScript).toHaveBeenCalledWith("/home/user/myapp", "cargo run");
    await waitFor(() => expect(caret).toHaveFocus());
  });

  it("More settings opens Settings → Workspaces → Projects", async () => {
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.click(screen.getByRole("button", { name: "Set run command" }));
    await userEvent.click(await screen.findByText("More settings…"));
    expect(mockSetShowSettings).toHaveBeenCalledWith(true, "projects");
  });

  it("points at the config file instead of offering commands it would override", async () => {
    mockGetWorkspaceConfig.mockResolvedValue({
      setup: [],
      teardown: [],
      run: null,
      worktree_includes: [],
    });
    mockGetProjectScripts.mockResolvedValue({
      setup: [],
      teardown: [],
      run: "db-cmd",
      worktree_includes: [],
    });
    renderTitlebarRunButton();
    await flushPromises();
    // The backend ignores DB scripts once a config file exists.
    await userEvent.click(screen.getByRole("button", { name: "Set run command" }));
    expect(await screen.findByText(".codemux/config.json")).toBeInTheDocument();
    // The file has no `run`, so the text asks for one instead of claiming
    // it is set.
    expect(screen.getByText(/Add a/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Run command")).toBeNull();
    expect(mockDetectRunCandidates).not.toHaveBeenCalled();
  });

  it("says the config file sets the run command when it has one", async () => {
    mockGetWorkspaceConfig.mockResolvedValue({
      setup: [],
      teardown: [],
      run: "yarn dev",
      worktree_includes: [],
    });
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.click(
      screen.getByRole("button", { name: "Configure run command" }),
    );
    expect(await screen.findByText(/sets its run command in/)).toBeInTheDocument();
    expect(screen.queryByText(/Add a/)).toBeNull();
  });

  it("re-reads the run command when the active project changes", async () => {
    mockGetProjectScripts.mockImplementation(async (path: string) => ({
      setup: [],
      teardown: [],
      run: path === "/home/user/myapp" ? "npm run dev" : null,
      worktree_includes: [],
    }));
    const { rerender } = renderTitlebarRunButton();
    await flushPromises();
    expect(screen.getByRole("button", { name: "Run" })).toBeInTheDocument();
    mockActiveWorkspace = { workspace_id: "ws-2", project_root: "/home/user/other" };
    rerender(
      <TooltipProvider>
        <RunButton workspaceId="ws-2" variant="titlebar" />
      </TooltipProvider>,
    );
    await flushPromises();
    expect(screen.getByRole("button", { name: "Set run command" })).toBeInTheDocument();
  });

  it("has no inline keyboard-shortcut badge in the DOM", async () => {
    renderTitlebarRunButton();
    await flushPromises();
    // The badge moved into the main segment's tooltip (mock-faithful
    // restyle) — it must not render as static DOM text any more.
    expect(screen.queryByText("Ctrl+Shift+G")).toBeNull();
  });

  it("shows the shortcut in the main segment's tooltip when unconfigured", async () => {
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.hover(screen.getByRole("button", { name: "Set run command" }));
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Set a run command");
    expect(within(tooltip).getByText("Ctrl+Shift+G")).toBeInTheDocument();
  });

  it("follows a rebound run shortcut in the tooltip", async () => {
    const original = useSyncedSettingsStore.getState().settings;
    try {
      renderTitlebarRunButton();
      await flushPromises();
      await userEvent.hover(screen.getByRole("button", { name: "Set run command" }));
      const tooltip = await screen.findByRole("tooltip");
      expect(within(tooltip).getByText("Ctrl+Shift+G")).toBeInTheDocument();
      // Rebind while the tooltip is already open: the keycap must re-render.
      act(() => {
        useSyncedSettingsStore.setState({
          settings: {
            ...original,
            keyboard: { ...original.keyboard, shortcuts: { runDevCommand: "Ctrl+Alt+P" } },
          },
        });
      });
      await waitFor(() =>
        expect(within(screen.getByRole("tooltip")).getByText("Ctrl+Alt+P")).toBeInTheDocument(),
      );
      expect(screen.queryByText("Ctrl+Shift+G")).toBeNull();
    } finally {
      useSyncedSettingsStore.setState({ settings: original });
    }
  });

  it("shows the configured command + shortcut in the main segment's tooltip when configured", async () => {
    mockGetProjectScripts.mockResolvedValue({
      setup: [],
      teardown: [],
      run: "npm run dev",
    });
    renderTitlebarRunButton();
    await flushPromises();
    await userEvent.hover(screen.getByRole("button", { name: "Run" }));
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("npm run dev");
    expect(within(tooltip).getByText("Ctrl+Shift+G")).toBeInTheDocument();
  });

  it("renders a 28px play icon and a narrow chevron, with no chip border", async () => {
    const { container } = renderTitlebarRunButton();
    await flushPromises();
    const group = screen.getByRole("group", { name: "Run" });
    expect(container.firstElementChild).toBe(group);
    expect(group.className).not.toContain("border");
    const buttons = group.querySelectorAll("button");
    expect(buttons).toHaveLength(2);
    expect(screen.getByTestId("titlebar-run").className).toContain("size-7");
    const caret = screen.getByRole("button", { name: "Configure run command" });
    expect(caret.className).toContain("w-4");
    expect(caret.className).toContain("h-7");
  });
});
