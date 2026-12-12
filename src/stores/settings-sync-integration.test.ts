/**
 * Integration tests for the unified settings architecture.
 * Verifies that the synced store is the single source of truth for per-user
 * settings, and that machine-local settings in the local store are unaffected
 * by login/logout cycles.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { UserSettings } from "@/tauri/types";

// ── Mock Tauri commands for BOTH stores ──

const mockDbGetAllSettings = vi.fn();
const mockDbSetSetting = vi.fn();
const mockGetSyncedSettings = vi.fn();
const mockUpdateSyncedSettings = vi.fn();
const mockUpdateSetting = vi.fn();
const mockResetSyncedSettings = vi.fn();

vi.mock("@/tauri/commands", () => ({
  dbGetAllSettings: (...a: unknown[]) => mockDbGetAllSettings(...a),
  dbSetSetting: (...a: unknown[]) => mockDbSetSetting(...a),
  getSyncedSettings: (...a: unknown[]) => mockGetSyncedSettings(...a),
  updateSyncedSettings: (...a: unknown[]) => mockUpdateSyncedSettings(...a),
  updateSetting: (...a: unknown[]) => mockUpdateSetting(...a),
  resetSyncedSettings: (...a: unknown[]) => mockResetSyncedSettings(...a),
}));

import { useSettingsStore } from "./settings-store";
import { useSyncedSettingsStore, DEFAULT_SETTINGS } from "./synced-settings-store";

// ── Helpers ──

/** Full non-default settings covering every per-user field. */
const FULL_CUSTOM: UserSettings = {
  appearance: { theme: "dark", shell_font: "Fira Code", terminal_font_size: 20, show_resource_monitor: true },
  editor: { default_ide: "cursor" },
  terminal: { scrollback_limit: 2000, cursor_style: "underline" },
  git: { default_base_branch: "develop" },
  source_control: { custom_hosts: {} },
  keyboard: { shortcuts: { "ctrl+s": "save", "ctrl+p": "palette" } },
  notifications: { sound_enabled: false, desktop_enabled: false },
  file_tree: { show_hidden_files: true },
  session_restore: { enabled: false, scrollback_lines: 5000, max_total_mb: 50 },
  agent_chat: { checkpoints_enabled: true, background_browser_desktop_viewport: false },
  browser: { default_viewport: null },
};

// ── Setup ──

beforeEach(() => {
  useSettingsStore.setState({ loaded: false, settings: {} });
  useSyncedSettingsStore.setState({
    settings: DEFAULT_SETTINGS,
    isLoading: true,
    isSyncing: false,
  });
  vi.clearAllMocks();
  mockDbSetSetting.mockResolvedValue(undefined);
});

// ── Tests ──
// Per-user load/replace/isolation and the SETTINGS_DEFAULTS key split are
// covered in synced-settings-store.test.ts and settings-store.test.ts; this
// file pins only the cross-store boundary.

describe("settings single-store integration", () => {
  it("machine-local settings are unaffected by a login/logout cycle", async () => {
    useSettingsStore.getState().set("terminal.color_theme", "system");
    useSettingsStore.getState().set("terminal.font_family", "Fira Code");
    useSettingsStore.getState().set("ai_commit_message_enabled", "false");

    // Login replaces every per-user field from the server.
    mockGetSyncedSettings.mockResolvedValue({ settings: FULL_CUSTOM, synced: true });
    await useSyncedSettingsStore.getState().loadSettings();
    expect(useSyncedSettingsStore.getState().settings).toEqual(FULL_CUSTOM);

    // Logout
    useSyncedSettingsStore.getState().replaceSessionSettings(DEFAULT_SETTINGS);

    expect(useSettingsStore.getState().get("terminal.color_theme")).toBe("system");
    expect(useSettingsStore.getState().get("terminal.font_family")).toBe("Fira Code");
    expect(useSettingsStore.getState().get("ai_commit_message_enabled")).toBe("false");
  });
});
