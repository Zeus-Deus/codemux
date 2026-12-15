import { setRemoteViewHost, remoteViewHost } from "@/remote/client-view";
import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mock Tauri commands ──

const mockDbGetAllSettings = vi.fn();
const mockDbSetSetting = vi.fn();

vi.mock("@/tauri/commands", () => ({
  dbGetAllSettings: (...args: unknown[]) => mockDbGetAllSettings(...args),
  dbSetSetting: (...args: unknown[]) => mockDbSetSetting(...args),
}));

// ── Mock synced-settings-store (needed for redirected per-user getters) ──

const mockSyncedState = {
  settings: {
    appearance: { theme: "system", shell_font: null as string | null, terminal_font_size: 13 },
    editor: { default_ide: null as string | null },
    terminal: { scrollback_limit: 10_000, cursor_style: "bar" },
    git: { default_base_branch: "main" },
    keyboard: { shortcuts: {} as Record<string, string> },
    notifications: { sound_enabled: true, desktop_enabled: true },
  },
};

const mockSyncedGetState = vi.fn(() => mockSyncedState);

vi.mock("./synced-settings-store", () => ({
  useSyncedSettingsStore: { getState: () => mockSyncedGetState() },
}));

import {
  useSettingsStore,
  SETTINGS_DEFAULTS,
  getTerminalCursorStyle,
  getTerminalColorTheme,
  selectLegacyTerminalFontFamily,
  getDefaultEditor,
  getDefaultBaseBranch,
  selectSidebarShowGitStats,
  selectSidebarAutoSettleDays,
  selectContinueWhenContextFull,
} from "./settings-store";

function stateWith(settings: Record<string, string>) {
  return { loaded: true, settings } as Parameters<
    typeof selectSidebarShowGitStats
  >[0];
}

describe("context handoff setting", () => {
  it("defaults on and respects an explicit device preference", () => {
    expect(selectContinueWhenContextFull(stateWith({}))).toBe(true);
    expect(selectContinueWhenContextFull(stateWith({ "agents.continue_when_context_full": "false" }))).toBe(false);
  });
});

describe("settings-store", () => {
  beforeEach(() => {
    useSettingsStore.setState({ loaded: false, settings: {} });
    vi.clearAllMocks();
    mockDbSetSetting.mockResolvedValue(undefined);

    // Default: synced store returns default settings
    mockSyncedGetState.mockReturnValue(mockSyncedState);
  });

  it("remembers browser preferences per paired desktop without writing machine settings", async () => {
    const host = remoteViewHost();
    vi.stubGlobal("__CODEMUX_REMOTE__", true);
    mockDbGetAllSettings.mockResolvedValue({ "appearance.density": "comfortable" });
    try {
      const { set, load, get } = useSettingsStore.getState();
      setRemoteViewHost("phone-test-a");
      set("appearance.density", "compact");
      set("agents.auto_resume_usage_limit", "false");
      setRemoteViewHost("phone-test-b");
      await load();
      expect(get("appearance.density")).toBe("comfortable");
      setRemoteViewHost("phone-test-a");
      await load();
      expect(get("appearance.density")).toBe("compact");
      expect(get("agents.auto_resume_usage_limit")).toBe("true");
      expect(mockDbSetSetting).not.toHaveBeenCalled();
    } finally {
      localStorage.removeItem("codemux.remote.preference:phone-test-a:appearance.density");
      setRemoteViewHost(host);
      vi.unstubAllGlobals();
    }
  });

  // ── Machine-local defaults ──

  describe("machine-local defaults", () => {
    it("get() falls back to the default, or empty string for an unknown key", () => {
      expect(getTerminalColorTheme()).toBe("app");
      expect(useSettingsStore.getState().get("terminal.color_theme")).toBe("app");
      expect(useSettingsStore.getState().get("nonexistent.key")).toBe("");
    });

    // The legacy machine-local terminal family is an override, not a default:
    // an install that never persisted one resolves from synced typography.
    it("selectLegacyTerminalFontFamily is undefined until a build persisted one", () => {
      expect(selectLegacyTerminalFontFamily(stateWith({}))).toBeUndefined();
      expect(
        selectLegacyTerminalFontFamily(stateWith({ "terminal.font_family": "Fira Code" })),
      ).toBe("Fira Code");
    });

    it("SETTINGS_DEFAULTS contains only machine-local keys", () => {
      // Machine-local keys present
      expect(SETTINGS_DEFAULTS["terminal.color_theme"]).toBe("app");
      expect(SETTINGS_DEFAULTS["terminal.font_family"]).toBeDefined();
      expect(SETTINGS_DEFAULTS["ai_commit_message_enabled"]).toBe("true");
      // Sidebar keys present
      expect(SETTINGS_DEFAULTS["sidebar.show_git_stats"]).toBe("true");
      expect(SETTINGS_DEFAULTS["sidebar.auto_settle_days"]).toBe("3");
      // Codemux no longer writes .mcp.json into workspaces, so its toggle is gone.
      expect(SETTINGS_DEFAULTS["auto_mcp_config"]).toBeUndefined();
      // Retired activity-indicator keys are gone, not migrated.
      expect(SETTINGS_DEFAULTS["agents.orb_match_activity"]).toBeUndefined();
      expect(SETTINGS_DEFAULTS["sidebar.working_indicator"]).toBeUndefined();
      expect(
        SETTINGS_DEFAULTS["sidebar.working_indicator_color"],
      ).toBeUndefined();
      // Per-user keys NOT present
      expect(SETTINGS_DEFAULTS["terminal.font_size"]).toBeUndefined();
      expect(SETTINGS_DEFAULTS["terminal.cursor_style"]).toBeUndefined();
      expect(SETTINGS_DEFAULTS["editor.default"]).toBeUndefined();
      expect(SETTINGS_DEFAULTS["git.default_base_branch"]).toBeUndefined();
      expect(SETTINGS_DEFAULTS["notification_sound_enabled"]).toBeUndefined();
    });
  });

  // ── Sidebar / working-indicator selectors ──

  describe("sidebar selectors", () => {
    it("read stored values and fall back to their defaults", () => {
      expect(selectSidebarShowGitStats(stateWith({}))).toBe(true);
      expect(
        selectSidebarShowGitStats(stateWith({ "sidebar.show_git_stats": "false" })),
      ).toBe(false);
      expect(selectSidebarAutoSettleDays(stateWith({}))).toBe(3);
      expect(
        selectSidebarAutoSettleDays(stateWith({ "sidebar.auto_settle_days": "off" })),
      ).toBeNull();
      expect(
        selectSidebarAutoSettleDays(stateWith({ "sidebar.auto_settle_days": "14" })),
      ).toBe(14);
    });

    // Migration contract: an old settings row is dropped on read, not
    // mapped onto anything. Loading an older settings blob must neither
    // throw nor change how anything renders.
    it("ignores retired activity-indicator keys left in stored settings", () => {
      const legacy = stateWith({
        "sidebar.working_indicator": "sweep",
        "sidebar.working_indicator_color": "accent-violet",
        "agents.orb_match_activity": "false",
      });
      expect(selectSidebarShowGitStats(legacy)).toBe(true);
    });
  });

  // ── Redirected per-user getters (read from synced store) ──

  describe("per-user getters redirect to synced store", () => {
    it("return synced defaults when the synced store is default", () => {
      expect(getTerminalCursorStyle()).toBe("bar");
      expect(getDefaultEditor()).toBe("");
      expect(getDefaultBaseBranch()).toBe("main");
    });

    it("read the synced store's values", () => {
      const defaults = mockSyncedState.settings;
      mockSyncedGetState.mockReturnValue({
        settings: {
          ...defaults,
          terminal: { ...defaults.terminal, cursor_style: "block" },
          editor: { default_ide: "cursor" },
          git: { default_base_branch: "develop" },
        },
      });
      expect(getTerminalCursorStyle()).toBe("block");
      expect(getDefaultEditor()).toBe("cursor");
      expect(getDefaultBaseBranch()).toBe("develop");
    });
  });

  // ── Loading from database ──

  describe("load()", () => {
    it("applies saved values from the database, even over already-loaded state", async () => {
      useSettingsStore.setState({ loaded: true, settings: { "terminal.color_theme": "app" } });
      mockDbGetAllSettings.mockResolvedValue({
        "terminal.color_theme": "system",
        "terminal.font_family": "Fira Code",
      });

      await useSettingsStore.getState().load();

      expect(useSettingsStore.getState().loaded).toBe(true);
      expect(getTerminalColorTheme()).toBe("system");
      expect(useSettingsStore.getState().get("terminal.font_family")).toBe("Fira Code");
    });

    // A first load must leave the boot splash whether SQLite returns rows,
    // nothing, or an error.
    it.each([
      ["an empty database", () => mockDbGetAllSettings.mockResolvedValue({})],
      ["a database error", () => mockDbGetAllSettings.mockRejectedValue(new Error("DB fail"))],
    ])("sets loaded=true on first load with %s", async (_label, arrange) => {
      expect(useSettingsStore.getState().loaded).toBe(false);
      arrange();

      await useSettingsStore.getState().load();

      expect(useSettingsStore.getState().loaded).toBe(true);
    });
  });

  // ── Setting values ──

  it("set() updates the store immediately and persists each key independently", () => {
    useSettingsStore.getState().set("terminal.color_theme", "system");
    useSettingsStore.getState().set("terminal.font_family", "Fira Code");

    expect(getTerminalColorTheme()).toBe("system");
    expect(useSettingsStore.getState().get("terminal.font_family")).toBe("Fira Code");
    expect(mockDbSetSetting).toHaveBeenCalledWith("terminal.color_theme", "system");
    expect(mockDbSetSetting).toHaveBeenCalledWith("terminal.font_family", "Fira Code");
  });
});
