import { create } from "zustand";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { remoteViewHost } from "@/remote/client-view";
import { dbGetAllSettings, dbSetSetting } from "@/tauri/commands";
import { useSyncedSettingsStore } from "./synced-settings-store";
import { setTerminalThemeMode } from "@/lib/terminal-theme-mode";

export const SETTINGS_DEFAULTS: Record<string, string> = {
  "terminal.color_theme": "app",
  "terminal.font_family": "'JetBrains Mono Variable', monospace",
  ai_commit_message_enabled: "true",
  ai_commit_message_cli: "",
  ai_commit_message_model: "",
  "ai.utility.mode": "auto",
  "ai.utility.provider": "",
  "ai.utility.model": "",
  "ai.utility.effort": "",
  ai_resolver_enabled: "false",
  ai_resolver_cli: "",
  ai_resolver_model: "",
  ai_resolver_strategy: "smart_merge",
  "appearance.palette": "cool",
  "appearance.density": "comfortable",
  "appearance.reduce_motion": "false",
  "sidebar.show_git_stats": "true",
  "sidebar.auto_settle_days": "3",
  "chat.code_wrap": "false",
  "agents.auto_resume_usage_limit": "true",
  "agents.auto_resume_after_restart": "true",
  "agents.background_compaction": "automatic",
  "agents.continue_when_context_full": "true",
  "agents.cross_provider_delegation": "true",
  "chat.default_provider": "",
  "chat.default_model": "",
  "chat.default_effort": "",
  "chat.default_checkout": "worktree",
  "diff.layout": "unified",
  "diff.hide_whitespace": "false",
  "diff.file_state": "expanded",
  "appearance.time_format": "system",
  "workflows.agents": "same_provider",
  "workflows.providers": "",
  "workflows.file_changes": "read_only",
  "workflows.size": "standard",
  "workflows.token_budget": "",
  "workflows.composer_button": "false",
  "worktree_cleanup.auto": "false",
};

export type AppearancePalette = "cool" | "warm";

export type AppearanceDensity = "comfortable" | "compact";

export type AutoSettleDays = "off" | "1" | "3" | "7" | "14";

export type NewChatCheckout = "worktree" | "current";

export type DiffLayoutPreference = "unified" | "split";

export type DiffFileState = "expanded" | "collapsed";

export type TimeFormat = "system" | "12h" | "24h";

interface SettingsState {
  loaded: boolean;
  settings: Record<string, string>;
}

interface SettingsActions {
  load: () => Promise<void>;
  get: (key: string) => string;
  set: (key: string, value: string) => void;
}

type SettingsStore = SettingsState & SettingsActions;

// Only choices made by the renderer belong in the paired browser. A hosted
// client can connect to several desktops on the same origin. Keep their
// overrides separate, falling back to each desktop's defaults until edited.
const BROWSER_PREFERENCES = new Set([
  "appearance.density", "appearance.reduce_motion", "appearance.time_format",
  "terminal.color_theme", "sidebar.show_git_stats", "sidebar.auto_settle_days",
  "chat.code_wrap", "chat.default_provider", "chat.default_model",
  "chat.default_effort", "chat.default_checkout", "providers.disabled",
  "diff.layout", "diff.hide_whitespace", "diff.file_state", "hermes.default_profile",
]);

function preferenceKey(key: string) {
  return `codemux.remote.preference:${remoteViewHost()}:${key}`;
}

function browserPreferences() {
  const values: Record<string, string> = {};
  try {
    for (const key of BROWSER_PREFERENCES) {
      const value = localStorage.getItem(preferenceKey(key));
      if (value !== null) values[key] = value;
    }
  } catch {
    // Private browsing can disable storage. Session-only changes still work.
  }
  return values;
}

export const useSettingsStore = create<SettingsStore>()((setState, getState) => ({
  loaded: false,
  settings: {},

  load: async () => {
    try {
      const saved = await dbGetAllSettings();
      const all = isRemoteClient() ? { ...saved, ...browserPreferences() } : saved;
      setTerminalThemeMode(all["terminal.color_theme"] ?? SETTINGS_DEFAULTS["terminal.color_theme"]);
      setState({ settings: all, loaded: true });
    } catch {
      setState({ loaded: true });
    }
  },

  get: (key: string) => {
    return getState().settings[key] ?? SETTINGS_DEFAULTS[key] ?? "";
  },

  set: (key: string, value: string) => {
    if (key === "terminal.color_theme") setTerminalThemeMode(value);
    setState((s) => ({
      settings: { ...s.settings, [key]: value },
    }));
    if (isRemoteClient()) {
      if (BROWSER_PREFERENCES.has(key)) {
        try {
          localStorage.setItem(preferenceKey(key), value);
        } catch {
          // The in-memory value remains usable for this visit.
        }
      }
      return;
    }
    dbSetSetting(key, value).catch(console.error);
  },
}));

function raw(key: string): string {
  return useSettingsStore.getState().settings[key] ?? SETTINGS_DEFAULTS[key] ?? "";
}

export function getTerminalColorTheme(): string {
  return raw("terminal.color_theme");
}

export function getNewChatCheckout(): NewChatCheckout {
  return raw("chat.default_checkout") === "current" ? "current" : "worktree";
}

export function getDiffLayoutPreference(): DiffLayoutPreference {
  return raw("diff.layout") === "split" ? "split" : "unified";
}

export function getHideWhitespacePreference(): boolean {
  return raw("diff.hide_whitespace") === "true";
}

export function getDiffFileState(): DiffFileState {
  return raw("diff.file_state") === "collapsed" ? "collapsed" : "expanded";
}

export function getTimeFormat(): TimeFormat {
  const value = raw("appearance.time_format");
  return value === "12h" || value === "24h" ? value : "system";
}

export function getTerminalCursorStyle(): string {
  return useSyncedSettingsStore.getState().settings.terminal.cursor_style;
}

export function getDefaultEditor(): string {
  return useSyncedSettingsStore.getState().settings.editor.default_ide ?? "";
}

export function getDefaultBaseBranch(): string {
  return useSyncedSettingsStore.getState().settings.git.default_base_branch;
}

export const selectTerminalColorTheme = (s: SettingsStore): string =>
  s.settings["terminal.color_theme"] ?? SETTINGS_DEFAULTS["terminal.color_theme"]!;

export const selectLegacyTerminalFontFamily = (s: SettingsStore): string | undefined =>
  s.settings["terminal.font_family"];

export const selectDensity = (s: SettingsStore): AppearanceDensity =>
  (s.settings["appearance.density"] ??
    SETTINGS_DEFAULTS["appearance.density"]!) as AppearanceDensity;

export const selectReduceMotion = (s: SettingsStore): boolean =>
  (s.settings["appearance.reduce_motion"] ??
    SETTINGS_DEFAULTS["appearance.reduce_motion"]!) === "true";

export const selectSidebarShowGitStats = (s: SettingsStore): boolean =>
  (s.settings["sidebar.show_git_stats"] ??
    SETTINGS_DEFAULTS["sidebar.show_git_stats"]!) !== "false";

export const selectSidebarAutoSettleDays = (s: SettingsStore): number | null => {
  const raw =
    s.settings["sidebar.auto_settle_days"] ??
    SETTINGS_DEFAULTS["sidebar.auto_settle_days"]!;
  if (raw === "off") return null;
  const days = Number(raw);
  return Number.isFinite(days) && days > 0 ? days : null;
};

export const selectChatCodeWrap = (s: SettingsStore): boolean =>
  (s.settings["chat.code_wrap"] ?? SETTINGS_DEFAULTS["chat.code_wrap"]!) ===
  "true";

export const selectAutoResumeUsageLimit = (s: SettingsStore): boolean =>
  (s.settings["agents.auto_resume_usage_limit"] ??
    SETTINGS_DEFAULTS["agents.auto_resume_usage_limit"]!) !== "false";

export const selectContinueWhenContextFull = (s: SettingsStore): boolean =>
  s.settings["agents.continue_when_context_full"] !== "false";

export const selectAutoResumeAfterRestart = (s: SettingsStore): boolean =>
  (s.settings["agents.auto_resume_after_restart"] ??
    SETTINGS_DEFAULTS["agents.auto_resume_after_restart"]!) !== "false";

export const selectCrossProviderDelegation = (s: SettingsStore): boolean =>
  (s.settings["agents.cross_provider_delegation"] ??
    SETTINGS_DEFAULTS["agents.cross_provider_delegation"]!) !== "false";

export const selectNewChatCheckout = (s: SettingsStore): NewChatCheckout =>
  (s.settings["chat.default_checkout"] ??
    SETTINGS_DEFAULTS["chat.default_checkout"]!) === "current"
    ? "current"
    : "worktree";

export const selectDiffLayoutPreference = (
  s: SettingsStore,
): DiffLayoutPreference =>
  (s.settings["diff.layout"] ?? SETTINGS_DEFAULTS["diff.layout"]!) === "split"
    ? "split"
    : "unified";

export const selectHideWhitespacePreference = (s: SettingsStore): boolean =>
  (s.settings["diff.hide_whitespace"] ??
    SETTINGS_DEFAULTS["diff.hide_whitespace"]!) === "true";

export const selectDiffFileState = (s: SettingsStore): DiffFileState =>
  (s.settings["diff.file_state"] ?? SETTINGS_DEFAULTS["diff.file_state"]!) ===
  "collapsed"
    ? "collapsed"
    : "expanded";

export const selectTimeFormat = (s: SettingsStore): TimeFormat => {
  const value =
    s.settings["appearance.time_format"] ??
    SETTINGS_DEFAULTS["appearance.time_format"]!;
  return value === "12h" || value === "24h" ? value : "system";
};
