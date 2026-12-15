import { create } from "zustand";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { remoteViewHost } from "@/remote/client-view";
import { dbGetAllSettings, dbSetSetting } from "@/tauri/commands";
import { useSyncedSettingsStore } from "./synced-settings-store";
import { setTerminalThemeMode } from "@/lib/terminal-theme-mode";

/** Machine-local settings only. Per-user settings live in synced-settings-store. */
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
  // Legacy migration input only. AppShell maps an explicitly persisted
  // "warm" value to the synced Warm Stone theme; new writes use appearance.theme.
  "appearance.palette": "cool",
  // Spacing density — "comfortable" (default) or "compact". Scales card
  // padding, grid gaps, and group rhythm via the root `data-density` attr.
  "appearance.density": "comfortable",
  // Force reduced motion regardless of the OS preference. Machine-local
  // because what the webview reports depends on this desktop's toolkit
  // settings. See ReducedMotionProvider.
  "appearance.reduce_motion": "false",
  // Whether the sidebar inbox cards show the ↑ahead and +/− diff numbers on
  // their mono meta line. The branch name always shows. See sidebar-inbox.tsx.
  "sidebar.show_git_stats": "true",
  // How many days a workspace card may sit without agent activity before the
  // inbox sweeps it into the Settled section on its own. "off" disables the
  // idle sweep (merged/closed-PR cards still auto-settle once idle). See
  // sidebar-inbox.tsx.
  "sidebar.auto_settle_days": "3",
  // Whether fenced code blocks in chat soft-wrap long lines. Off keeps each
  // line intact behind a horizontal scroll (better for diffs and tables of
  // output); on trades that for no sideways scrolling. Supplies each block's
  // default, applied as `data-wrap` on the card — see ChatCodeBlock.tsx.
  "chat.code_wrap": "false",
  // Whether a run the provider stopped on a subscription usage limit resumes
  // on its own once the provider's reported reset time passes. Read by the
  // backend when it schedules the resume (at most two automatic attempts
  // before it waits for the user); the composer strip always offers a
  // manual Resume either way.
  "agents.auto_resume_usage_limit": "true",
  // Whether a Claude or Codex chat whose turn was running when the app quit
  // or crashed continues on its own at the next launch, told to check the current
  // state first. Read by the backend at launch; off leaves the manual
  // Continue.
  "agents.auto_resume_after_restart": "true",
  "agents.background_compaction": "automatic",
  "agents.continue_when_context_full": "true",
  // Whether Full-access Claude and Codex chats get the `delegate_task`
  // tool, which hands a task to another installed agent in a tab beside the
  // chat. Read by the backend when it lists and runs the tool.
  "agents.cross_provider_delegation": "true",
  // What a brand-new chat draft starts with. An empty provider means
  // "Automatic": Claude on its provider-default model, the behavior before
  // these keys existed. Effort is only applied when the chosen model still
  // offers it. See src/lib/agent-chat/new-chat-defaults.ts.
  "chat.default_provider": "",
  "chat.default_model": "",
  "chat.default_effort": "",
  // Where a new chat runs: "worktree" (an isolated checkout per chat) or
  // "current" (the project's checked-out branch). The composer can still
  // flip it per chat.
  "chat.default_checkout": "worktree",
  // Diff habits. The layout toggle in a diff toolbar writes back here, so
  // the last choice becomes the default everywhere. Whitespace and the
  // collapsed state apply to the pull request Code tab, the surface that
  // renders every file of a diff at once.
  "diff.layout": "unified",
  "diff.hide_whitespace": "false",
  "diff.file_state": "expanded",
  // Clock style for timestamps: "system" follows the locale, "12h"/"24h"
  // force it. See src/lib/time-format.ts.
  "appearance.time_format": "system",
  // Settings → Workflows. Machine-local because workflows only run against
  // this machine's local workspaces. See src/lib/workflows/workflow-settings.ts.
  "workflows.agents": "same_provider",
  // JSON map of provider → { enabled, model }. Empty means the defaults.
  "workflows.providers": "",
  "workflows.file_changes": "read_only",
  "workflows.size": "standard",
  "workflows.token_budget": "",
  "workflows.composer_button": "false",
  // Whether the backend's stale-worktree sweep removes what it finds instead
  // of offering it in a toast. Written through `worktree_cleanup_set_auto`
  // so enabling it sweeps right away. See worktree_cleanup.rs.
  "worktree_cleanup.auto": "false",
};

/** Color palette variant. */
export type AppearancePalette = "cool" | "warm";

/** Spacing density mode. */
export type AppearanceDensity = "comfortable" | "compact";

/** Idle-sweep window for the inbox auto-settle. "off" disables the
 *  inactivity rule; the numeric values are day counts. */
export type AutoSettleDays = "off" | "1" | "3" | "7" | "14";

/** Where a new chat runs by default. */
export type NewChatCheckout = "worktree" | "current";

export type DiffLayoutPreference = "unified" | "split";

/** Whether diff files open expanded or collapsed. */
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

// ── Machine-local imperative getters ──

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

// ── Per-user imperative getters (redirect to synced store for backward compat) ──

export function getTerminalCursorStyle(): string {
  return useSyncedSettingsStore.getState().settings.terminal.cursor_style;
}

export function getDefaultEditor(): string {
  return useSyncedSettingsStore.getState().settings.editor.default_ide ?? "";
}

export function getDefaultBaseBranch(): string {
  return useSyncedSettingsStore.getState().settings.git.default_base_branch;
}

// ── Machine-local React hook selectors ──

export const selectTerminalColorTheme = (s: SettingsStore): string =>
  s.settings["terminal.color_theme"] ?? SETTINGS_DEFAULTS["terminal.color_theme"]!;

/** Only a value an older build actually persisted; unset installs resolve
 * their terminal family from synced typography instead of this default. */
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

/** Idle-sweep window in days, or null when the inactivity rule is off. */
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

/** Whether usage-limited runs resume automatically at the reset. Default on. */
export const selectAutoResumeUsageLimit = (s: SettingsStore): boolean =>
  (s.settings["agents.auto_resume_usage_limit"] ??
    SETTINGS_DEFAULTS["agents.auto_resume_usage_limit"]!) !== "false";

/** Whether chats cut off by a quit or crash continue at the next launch.
 *  Default on. */
export const selectContinueWhenContextFull = (s: SettingsStore): boolean =>
  s.settings["agents.continue_when_context_full"] !== "false";

export const selectAutoResumeAfterRestart = (s: SettingsStore): boolean =>
  (s.settings["agents.auto_resume_after_restart"] ??
    SETTINGS_DEFAULTS["agents.auto_resume_after_restart"]!) !== "false";

/** Whether chats may delegate tasks to other installed agents. Default
 *  on; it only acts when the user asks for another agent. */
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
