import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/tauri/commands", async (original) => ({
  ...await original<typeof import("@/tauri/commands")>(),
  dbSetSetting: vi.fn().mockResolvedValue(undefined),
}));

const mocks = vi.hoisted(() => {
  const settings = {
    appearance: {
      theme: "default",
      custom_themes: [] as unknown[],
      shell_font: null,
      terminal_font_size: 13,
      show_resource_monitor: true,
    },
    editor: { default_ide: null },
    terminal: { scrollback_limit: 10_000, cursor_style: "bar" },
    git: { default_base_branch: "main" },
    source_control: { custom_hosts: {} },
    keyboard: { shortcuts: {} },
    notifications: { sound_enabled: true, desktop_enabled: true },
    file_tree: { show_hidden_files: false },
    session_restore: { enabled: true, scrollback_lines: 10_000, max_total_mb: 100 },
    agent_chat: { checkpoints_enabled: false, background_browser_desktop_viewport: true },
    browser: { default_viewport: null },
  };
  return {
    settings,
    updateSetting: vi.fn().mockResolvedValue(undefined),
    updateSettings: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("@/stores/synced-settings-store", () => {
  const useSyncedSettingsStore = Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector(mocks),
    { getState: () => mocks },
  );
  return { useSyncedSettingsStore };
});

import { ThemeStudio } from "./theme-studio";
import { applyTheme, BUILT_IN_THEMES, createGeneratedTheme, parseCustomThemes, themeToSyntaxColors } from "@/lib/themes";
import { omarchyToTheme } from "@/lib/omarchy-theme";
import { fallbackTheme } from "@/hooks/use-theme-colors";
import { useUIStore, type ThemeStudioRequest } from "@/stores/ui-store";

function openStudio(request: ThemeStudioRequest) {
  render(<ThemeStudio />);
  act(() => useUIStore.getState().openThemeStudio(request));
}

afterEach(cleanup);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings.appearance.theme = "default";
  mocks.settings.appearance.custom_themes = [];
  useUIStore.getState().closeThemeStudio();
  document.documentElement.removeAttribute("data-theme-id");
});

describe("ThemeStudio", () => {
  it("keeps the mobile edit when going to preview and back without applying it", () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }));
    try {
      openStudio({ mode: "generate" });
      const name = screen.getByLabelText<HTMLInputElement>("Theme name");
      fireEvent.change(name, { target: { value: "Dusk" } });
      fireEvent.click(screen.getByRole("button", { name: "Preview" }));
      expect(screen.getByRole("dialog").dataset.preview).toBe("true");
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.getByRole("dialog").dataset.preview).toBe("false");
      expect(name.value).toBe("Dusk");
      expect(mocks.updateSettings).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("saves the custom payload and selected id in one atomic settings write", async () => {
    openStudio({ mode: "generate" });

    fireEvent.click(screen.getByRole("button", { name: /Save and apply/i }));

    await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(1));
    expect(mocks.updateSetting).not.toHaveBeenCalled();
    const saved = mocks.updateSettings.mock.calls[0]![0];
    expect(saved.appearance.theme).toBe("custom-night-signal");
    expect(saved.appearance.custom_themes).toHaveLength(1);
    expect(saved.appearance.custom_themes[0].id).toBe("custom-night-signal");
    expect(document.documentElement.dataset.themeId).toBe("custom-night-signal");
  });

  it("keeps Omarchy's terminal cursor and selection on a saved copy", async () => {
    const colors = { ...fallbackTheme, cursor: "#f6dcac", selection_foreground: "#eeeeee", selection_background: "#134e5a" };
    openStudio({ mode: "generate", copyTheme: omarchyToTheme({ name: "Retro 82", scheme: "dark", colors }) });
    fireEvent.click(screen.getByRole("button", { name: /Save and apply/i }));

    await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(1));
    const saved = mocks.updateSettings.mock.calls[0]![0];
    const [reloaded] = parseCustomThemes(JSON.parse(JSON.stringify(saved.appearance.custom_themes)));
    const terminal = themeToSyntaxColors(reloaded!);
    expect(terminal.cursor).toBe(colors.cursor);
    expect(terminal.selection_foreground).toBe(colors.selection_foreground);
    expect(terminal.selection_background).toBe(colors.selection_background);
  });

  it("reopens generated themes from their seeds and preserves their stable id", async () => {
    const theme = createGeneratedTheme("Saved Signal", "#11161a", "#e8956a", "custom-stable-signal");
    mocks.settings.appearance.theme = theme.id;
    mocks.settings.appearance.custom_themes = [theme];
    openStudio({ editThemeId: theme.id });

    expect(screen.getByRole("radio", { name: "Generate" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByLabelText("Background color")).toHaveValue("#11161a");
    fireEvent.click(screen.getByRole("button", { name: /Save and apply/i }));

    await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(1));
    const saved = mocks.updateSettings.mock.calls[0]![0];
    expect(saved.appearance.theme).toBe("custom-stable-signal");
    expect(saved.appearance.custom_themes).toHaveLength(1);
  });

  it("reopens a seedless theme straight into the role editor — there is nothing else to reopen", () => {
    const theme = {
      ...createGeneratedTheme("Imported", "#121820", "#70b8ff", "custom-imported"),
      source: "json" as const,
      seeds: undefined,
    };
    mocks.settings.appearance.theme = theme.id;
    mocks.settings.appearance.custom_themes = [theme];
    openStudio({ editThemeId: theme.id });

    expect(screen.getByRole("textbox", { name: "Background value" })).toHaveValue("#121820");
    expect(screen.getByRole("textbox", { name: "Bright White value" })).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: "Generate" })).toBeNull();
  });
});

describe("ThemeStudio — custom theme lifecycle", () => {
  function savedTheme() {
    const theme = createGeneratedTheme("Saved Signal", "#11161a", "#e8956a", "custom-saved");
    mocks.settings.appearance.theme = theme.id;
    mocks.settings.appearance.custom_themes = [theme];
    return theme;
  }

  it("offers export and delete only once the theme exists; deleting the applied one falls back to Graphite", async () => {
    openStudio({ mode: "generate" });
    expect(screen.queryByRole("button", { name: "Export" })).toBeNull();

    cleanup();
    savedTheme();
    openStudio({ editThemeId: "custom-saved" });
    expect(screen.getByRole("button", { name: "Export" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Delete Saved Signal/ }));

    await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(1));
    const saved = mocks.updateSettings.mock.calls[0]![0];
    expect(saved.appearance.custom_themes).toEqual([]);
    expect(saved.appearance.theme).toBe("default");
    expect(document.documentElement.dataset.themeId).toBe("default");
    expect(useUIStore.getState().themeStudio).toBeNull();
  });
});

describe("ThemeStudio — turn 4 modal", () => {
  it("leaves the running app alone — the preview is a panel, not the root", () => {
    applyTheme(BUILT_IN_THEMES[0]!, { animate: false, persist: false });
    openStudio({ mode: "generate" });

    expect(document.documentElement.dataset.themeId).toBe("default");
    fireEvent.change(screen.getByLabelText("Background color"), {
      target: { value: "#0d1b2a" },
    });
    expect(document.documentElement.dataset.themeId).toBe("default");
  });

  it("makes a light theme from a light background instead of refusing it", async () => {
    openStudio({ mode: "generate" });

    fireEvent.change(screen.getByRole("textbox", { name: "Background value" }), {
      target: { value: "#fbfbfa" },
    });

    expect(screen.queryByText(/dark-only/)).toBeNull();
    expect(screen.getByText("· light")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Save and apply/i }));
    await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(1));
    const saved = mocks.updateSettings.mock.calls[0]![0];
    expect(saved.appearance.custom_themes[0].scheme).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.dataset.themeScheme).toBe("light");
  });

  it("parses on paste — there is no Parse button — and names the roles it had to invent", async () => {
    openStudio({ mode: "import" });
    fireEvent.click(screen.getByRole("radio", { name: "shadcn / Tailwind" }));

    expect(screen.queryByRole("button", { name: /Parse/i })).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Theme source" }), {
      target: { value: ".dark { --background: #11161a; --primary: #e8956a; }" },
    });

    await waitFor(() =>
      expect(screen.getByText(/Recognised a/)).toBeInTheDocument(),
    );
    expect(screen.getByText("shadcn")).toBeInTheDocument();
    expect(screen.getByText(/roles mapped/)).toBeInTheDocument();
    expect(screen.getByText(/roles? filled in for you/)).toBeInTheDocument();
    expect(screen.getAllByText("derived").length).toBeGreaterThan(0);
  });

  it("shows a showable error and no candidate when the paste is junk", async () => {
    openStudio({ mode: "import" });
    fireEvent.click(screen.getByRole("radio", { name: "shadcn / Tailwind" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Theme source" }), {
      target: { value: "totally not a theme" },
    });

    await waitFor(() =>
      expect(screen.getByText(/Paste a Codemux theme JSON/)).toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: /Save and apply/ })).toBeDisabled();
  });

  it("offers Generate and Import only, with the role editor behind a link", () => {
    openStudio({ mode: "generate" });

    expect(screen.getByRole("radio", { name: "Generate" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Import" })).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: /Role editor/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Edit roles by hand/ }));
    expect(screen.getByRole("textbox", { name: "Background value" })).toBeInTheDocument();
  });

  it("swaps the left column for the Marketplace search under the VS Code source", () => {
    openStudio({ mode: "import" });

    expect(screen.getByRole("radio", { name: "VS Code" })).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("textbox", { name: "Search the VS Code Marketplace" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Theme source" })).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "shadcn / Tailwind" }));
    expect(screen.getByRole("textbox", { name: "Theme source" })).toBeInTheDocument();
    expect(
      screen.queryByRole("textbox", { name: "Search the VS Code Marketplace" }),
    ).toBeNull();
  });
});
