import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  RIGHT_PANEL_MAX_STORED_WIDTH,
  RIGHT_PANEL_MIN_WIDTH,
} from "@/lib/right-panel-width";
import { useAppStore } from "@/stores/app-store";
import { undockBrowserFromRightPanel } from "@/tauri/commands";
import type {
  ModelSelection,
  NewWorkspaceDraft,
  PendingWorkspace,
} from "@/tauri/types";
import { selectUtilityPage } from "@/lib/utility-pages";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { remoteViewHost } from "@/remote/client-view";
import { composerFallback, currentFocus, focusWhenRendered, isTouchScreen } from "@/lib/focus-return";

export type RightPanelCorePane =
  | "changes"
  | "files"
  | "review"
  | "orchestration"
  | "workflows"
  | "tasks"
  | "subagents"
  | "side-chat"
  | "diff"
  | "browser";

export const RIGHT_PANEL_EMPTY = "empty";

export type AddProjectTab = "open" | "clone" | "new";

export type ThemeStudioRequest =
  { mode: "generate"; copyTheme?: import("@/lib/themes").ThemeDefinition } | { mode: "import" } | { editThemeId: string };

export type RightPanelTab =
  RightPanelCorePane | `subagent:${string}:${string}` | `doc:${string}` | `plugin:${string}:${string}` | typeof RIGHT_PANEL_EMPTY;

export const DEFAULT_RIGHT_PANEL_PANES: readonly RightPanelTab[] = [
  "files",
  "changes",
  "review",
];

function withPane(
  list: readonly RightPanelTab[],
  pane: RightPanelTab,
): RightPanelTab[] {
  if (pane.startsWith("subagent:")) {
    const index = list.findIndex((id) => id.startsWith("subagent:"));
    const next = list.filter((id) => !id.startsWith("subagent:"));
    next.splice(index < 0 ? next.length : index, 0, pane);
    return next;
  }
  return list.includes(pane) ? [...list] : [...list, pane];
}

function isBrowserDocked(workspaceId: string): boolean {
  return (
    useAppStore
      .getState()
      .appState?.agent_browser_sessions?.some(
        (abs) => abs.workspace_id === workspaceId && abs.right_panel_docked,
      ) === true
  );
}

interface UIStore {
  rightPanelTabs: Record<string, RightPanelTab | null>;
  rightPanelLastTabs: Record<string, RightPanelTab>;
  rightPanelPanes: Record<string, RightPanelTab[]>;
  rightPanelDismissedPanes: Record<string, RightPanelTab[]>;
  sidebarWidth: number;
  sidebarOpen: boolean;
  rightPanelWidth: number | null;
  rightPanelRowWidth: number;
  rightPanelMaximized: boolean;
  workspaceDetailsOpen: boolean;
  workspaceDetailsMode: "pinned" | "popover";
  workspaceDetailsPopoverOpen: boolean;
  workspaceDetailsHosted: boolean;
  fileSearchTarget: "editor" | "right-panel";
  showNewWorkspaceDialog: boolean;
  newWorkspaceProjectDir: string | null;
  newWorkspaceDraft: NewWorkspaceDraft | null;
  showSettings: boolean;
  settingsSection: string | null;
  settingsNavigationVersion: number;
  pendingPluginSettingsSelection: string | null;
  pendingPresetCreate: boolean;
  showAutomations: boolean;
  showDevices: boolean;
  showPullRequests: boolean;
  showUsage: boolean;
  showPluginPage: string | null;
  pendingPrSelection: { projectRoot: string; number: number; url?: string } | null;
  prBadgeSeen: string[];
  renameWorkspaceId: string | null;
  showFileSearch: boolean;
  showContentSearch: boolean;
  pendingWorkspaces: PendingWorkspace[];
  lastSelectedAgentId: string | null;
  lastModelSelections: Record<string, ModelSelection>;
  showCommandPalette: boolean;
  commandPaletteQuery: string | null;
  showShortcutsSheet: boolean;
  launcherOpenRequest: number;
  setShowShortcutsSheet: (show: boolean) => void;
  requestOpenLauncher: () => void;
  themeStudio: ThemeStudioRequest | null;
  showLocalSessionImport: boolean;
  localSessionImportOfferDismissed: boolean;
  dismissLocalSessionImportOffer: () => void;
  setShowLocalSessionImport: (show: boolean) => void;
  addProjectSheet: AddProjectTab | null;
  projectsLocation: string | null;
  remoteProjectsLocations: Record<string, string>;
  onboardingProjectDir: string | null;
  hasSeenOnboarding: boolean;
  firstRunDone: boolean;
  sidebarToggleFn: (() => void) | null;
  expandProjectRequest: string | null;
  subagentEnterRequest: {
    threadId: string;
    subagentId: string | null;
    childId?: string;
    nonce: number;
  } | null;
  subagentsHistoryOpen: boolean;
  dismissedSubagentAttention: string[];

  getRightPanelTab: (workspaceId: string) => RightPanelTab | null;
  setRightPanelTab: (workspaceId: string, tab: RightPanelTab | null) => void;
  /** Explicitly browse all tools, even when reopening a collapsed panel
   *  would normally restore its last pane. */
  openRightPanelPicker: (workspaceId: string) => void;
  /** Hide the panel. The one collapse path — every caller (titlebar cluster,
   *  the panel's own close button, the keybind, the legacy tab bar) routes
   *  here, and `setRightPanelTab(ws, null)` delegates to it, so the "a
   *  collapsed panel is not a surface" rule cannot be bypassed. */
  collapseRightPanel: (workspaceId: string) => void;
  toggleRightPanel: (workspaceId: string, tab: RightPanelTab) => void;
  getRightPanelPanes: (workspaceId: string) => RightPanelTab[];
  addRightPanelPane: (workspaceId: string, pane: RightPanelTab) => void;
  closeRightPanelPane: (workspaceId: string, pane: RightPanelTab) => void;
  forgetRightPanelPanes: (forget: (pane: RightPanelTab) => boolean) => void;
  reorderRightPanelPanes: (
    workspaceId: string,
    order: readonly RightPanelTab[],
  ) => void;
  setSidebarWidth: (width: number) => void;
  setSidebarOpen: (open: boolean) => void;
  setRightPanelWidth: (width: number | null) => void;
  resetRightPanelWidth: () => void;
  setRightPanelRowWidth: (width: number) => void;
  toggleRightPanelMaximized: (workspaceId: string) => void;
  setWorkspaceDetailsMode: (mode: "pinned" | "popover") => void;
  setWorkspaceDetailsPopoverOpen: (open: boolean) => void;
  setWorkspaceDetailsHosted: (hosted: boolean) => void;
  toggleWorkspaceDetails: () => void;
  setShowNewWorkspaceDialog: (
    show: boolean,
    projectDir?: string | null,
  ) => void;
  setShowSettings: (show: boolean, section?: string | null) => void;
  openPluginSettings: (installationId?: string | null) => void;
  requestNewPreset: () => void;
  clearPendingPresetCreate: () => void;
  setShowAutomations: (show: boolean) => void;
  setShowDevices: (show: boolean) => void;
  setShowUsage: (show: boolean) => void;
  closeUtilityPages: () => void;
  setShowPluginPage: (id: string | null) => void;
  setShowPullRequests: (
    show: boolean,
    select?: { projectRoot: string; number: number; url?: string } | null,
  ) => void;
  clearPendingPrSelection: () => void;
  markPrBadgeSeen: (keys: string[]) => void;
  requestRenameWorkspace: (workspaceId: string) => void;
  closeRenameWorkspace: () => void;
  setShowFileSearch: (show: boolean, target?: "editor" | "right-panel") => void;
  setShowContentSearch: (show: boolean) => void;
  addPendingWorkspace: (pw: PendingWorkspace) => void;
  removePendingWorkspace: (id: string) => void;
  failPendingWorkspace: (id: string, error: string) => void;
  reopenPendingWorkspace: (id: string) => void;
  setLastSelectedAgentId: (id: string | null) => void;
  setLastModelSelection: (family: string, selection: ModelSelection) => void;
  setShowCommandPalette: (show: boolean) => void;
  toggleCommandPalette: () => void;
  openCommandPaletteWith: (query: string) => void;
  takeCommandPaletteQuery: () => string | null;
  openThemeStudio: (request: ThemeStudioRequest) => void;
  closeThemeStudio: () => void;
  setAddProjectSheet: (tab: AddProjectTab | null) => void;
  setProjectsLocation: (dir: string) => void;
  setOnboardingProjectDir: (dir: string | null) => void;
  setSidebarToggleFn: (fn: (() => void) | null) => void;
  requestExpandProject: (projectPath: string) => void;
  clearExpandProjectRequest: (projectPath: string) => void;
  requestEnterSubagent: (threadId: string, subagentId: string | null, childId?: string) => void;
  clearSubagentEnterRequest: () => void;
  setSubagentsHistoryOpen: (open: boolean) => void;
  dismissSubagentAttention: (id: string) => void;
}

const NO_UTILITY_PAGE = {
  showAutomations: false,
  showDevices: false,
  showPullRequests: false,
  showUsage: false,
  showPluginPage: null,
  pendingPrSelection: null,
} as const;

const MAX_DISMISSED_SUBAGENTS = 200;

export const SETTINGS_SEARCH_SELECTOR = 'input[aria-label="Search settings"]';

let settingsFocusOrigin: HTMLElement | null = null;

function moveFocusForSettings(wasOpen: boolean, open: boolean): void {
  if (typeof document === "undefined" || wasOpen === open) return;
  if (open) {
    settingsFocusOrigin = currentFocus();
    if (!isTouchScreen()) {
      focusWhenRendered(() => [document.querySelector<HTMLElement>(SETTINGS_SEARCH_SELECTOR)]);
    }
    return;
  }
  const origin = settingsFocusOrigin;
  settingsFocusOrigin = null;
  focusWhenRendered(() => [origin, composerFallback()]);
}

export const useUIStore = create<UIStore>()(
  persist(
    (set, get) => ({
      rightPanelTabs: {},
      rightPanelLastTabs: {},
      rightPanelPanes: {},
      rightPanelDismissedPanes: {},
      sidebarWidth: 288,
      sidebarOpen: true,
      rightPanelWidth: null,
      rightPanelRowWidth: 0,
      rightPanelMaximized: false,
      workspaceDetailsOpen: true,
      workspaceDetailsMode: "pinned",
      workspaceDetailsPopoverOpen: false,
      workspaceDetailsHosted: false,
      fileSearchTarget: "editor",
      showNewWorkspaceDialog: false,
      newWorkspaceProjectDir: null,
      newWorkspaceDraft: null,
      showSettings: false,
      settingsSection: null,
      pendingPluginSettingsSelection: null,
      settingsNavigationVersion: 0,
      pendingPresetCreate: false,
      showAutomations: false,
      showDevices: false,
      showPullRequests: false,
      showUsage: false,
      showPluginPage: null,
      pendingPrSelection: null,
      prBadgeSeen: [],
      renameWorkspaceId: null,
      showFileSearch: false,
      showContentSearch: false,
      pendingWorkspaces: [],
      lastSelectedAgentId: null,
      lastModelSelections: {},
      showCommandPalette: false,
      commandPaletteQuery: null,
      showShortcutsSheet: false,
      launcherOpenRequest: 0,
      themeStudio: null,
      showLocalSessionImport: false,
      localSessionImportOfferDismissed: false,
      dismissLocalSessionImportOffer: () => set({ localSessionImportOfferDismissed: true }),
      setShowLocalSessionImport: (show) => set({ showLocalSessionImport: show }),
      addProjectSheet: null,
      projectsLocation: null,
      remoteProjectsLocations: {},
      onboardingProjectDir: null,
      hasSeenOnboarding: false,
      firstRunDone: false,
      sidebarToggleFn: null,
      expandProjectRequest: null,
      subagentEnterRequest: null,
      subagentsHistoryOpen: false,
      dismissedSubagentAttention: [],

      getRightPanelTab: (workspaceId) =>
        get().rightPanelTabs[workspaceId] ?? null,

      openRightPanelPicker: (workspaceId) => set((s) => ({
        rightPanelTabs: { ...s.rightPanelTabs, [workspaceId]: RIGHT_PANEL_EMPTY },
      })),

      setRightPanelTab: (workspaceId, tab) => {
        if (tab === null) {
          get().collapseRightPanel(workspaceId);
          return;
        }
        set((s) => {
          const list =
            s.rightPanelPanes[workspaceId] ?? DEFAULT_RIGHT_PANEL_PANES;
          if (tab === RIGHT_PANEL_EMPTY) {
            const last = s.rightPanelLastTabs[workspaceId];
            const restored =
              s.rightPanelTabs[workspaceId] == null &&
              last &&
              list.includes(last)
                ? last
                : tab;
            return {
              rightPanelTabs: { ...s.rightPanelTabs, [workspaceId]: restored },
            };
          }
          const tabs = { ...s.rightPanelTabs, [workspaceId]: tab };
          const dismissed = s.rightPanelDismissedPanes[workspaceId] ?? [];
          return {
            rightPanelTabs: tabs,
            rightPanelPanes: {
              ...s.rightPanelPanes,
              [workspaceId]: withPane(list, tab),
            },
            rightPanelDismissedPanes: {
              ...s.rightPanelDismissedPanes,
              [workspaceId]: dismissed.filter((p) => p !== tab),
            },
          };
        });
      },

      collapseRightPanel: (workspaceId) => {
        if (isBrowserDocked(workspaceId)) {
          undockBrowserFromRightPanel(workspaceId, false).catch(console.error);
        }
        set((s) => {
          const active = s.rightPanelTabs[workspaceId] ?? null;
          return {
            rightPanelTabs: { ...s.rightPanelTabs, [workspaceId]: null },
            rightPanelLastTabs:
              active === null || active === RIGHT_PANEL_EMPTY
                ? s.rightPanelLastTabs
                : { ...s.rightPanelLastTabs, [workspaceId]: active },
            rightPanelMaximized: false,
          };
        });
      },

      toggleRightPanel: (workspaceId, tab) => {
        const current = get().rightPanelTabs[workspaceId] ?? null;
        get().setRightPanelTab(workspaceId, current === tab ? null : tab);
      },

      getRightPanelPanes: (workspaceId) =>
        get().rightPanelPanes[workspaceId] ?? [...DEFAULT_RIGHT_PANEL_PANES],

      addRightPanelPane: (workspaceId, pane) =>
        set((s) => {
          const list =
            s.rightPanelPanes[workspaceId] ?? DEFAULT_RIGHT_PANEL_PANES;
          if (list.includes(pane)) return s;
          return {
            rightPanelPanes: {
              ...s.rightPanelPanes,
              [workspaceId]: [...list, pane],
            },
          };
        }),

      closeRightPanelPane: (workspaceId, pane) =>
        set((s) => {
          const list =
            s.rightPanelPanes[workspaceId] ?? DEFAULT_RIGHT_PANEL_PANES;
          const index = list.indexOf(pane);
          if (index === -1) return s;
          const next = list.filter((p) => p !== pane);
          const active = s.rightPanelTabs[workspaceId] ?? null;
          const dismissed = s.rightPanelDismissedPanes[workspaceId] ?? [];
          return {
            rightPanelPanes: { ...s.rightPanelPanes, [workspaceId]: next },
            rightPanelDismissedPanes: {
              ...s.rightPanelDismissedPanes,
              [workspaceId]: dismissed.includes(pane)
                ? dismissed
                : [...dismissed, pane],
            },
            rightPanelTabs: {
              ...s.rightPanelTabs,
              [workspaceId]:
                active === pane
                  ? (next[Math.min(index, next.length - 1)] ??
                    RIGHT_PANEL_EMPTY)
                  : active,
            },
          };
        }),

      forgetRightPanelPanes: (forget) =>
        set((s) => {
          const panes = { ...s.rightPanelPanes };
          const dismissed = { ...s.rightPanelDismissedPanes };
          const tabs = { ...s.rightPanelTabs };
          const lastTabs = { ...s.rightPanelLastTabs };
          let changed = false;
          for (const [workspaceId, list] of Object.entries(s.rightPanelPanes)) {
            if (!list.some(forget)) continue;
            changed = true;
            const next = list.filter((p) => !forget(p));
            panes[workspaceId] = next;
            const active = s.rightPanelTabs[workspaceId] ?? null;
            if (active !== null && forget(active)) {
              const index = list.indexOf(active);
              const kept = list.slice(0, index).filter((p) => !forget(p));
              tabs[workspaceId] =
                next[Math.min(kept.length, next.length - 1)] ??
                RIGHT_PANEL_EMPTY;
            }
          }
          for (const [workspaceId, tab] of Object.entries(tabs)) {
            if (tab === null || !forget(tab)) continue;
            changed = true;
            tabs[workspaceId] =
              (panes[workspaceId] ?? DEFAULT_RIGHT_PANEL_PANES)[0] ??
              RIGHT_PANEL_EMPTY;
          }
          for (const [workspaceId, list] of Object.entries(dismissed)) {
            if (!list.some(forget)) continue;
            changed = true;
            dismissed[workspaceId] = list.filter((p) => !forget(p));
          }
          for (const [workspaceId, tab] of Object.entries(lastTabs)) {
            if (!forget(tab)) continue;
            changed = true;
            delete lastTabs[workspaceId];
          }
          return changed
            ? {
                rightPanelPanes: panes,
                rightPanelDismissedPanes: dismissed,
                rightPanelTabs: tabs,
                rightPanelLastTabs: lastTabs,
              }
            : s;
        }),

      reorderRightPanelPanes: (workspaceId, order) =>
        set((s) => {
          const list =
            s.rightPanelPanes[workspaceId] ?? DEFAULT_RIGHT_PANEL_PANES;
          const shown = new Set(order.filter((id) => list.includes(id)));
          const queue = [...shown];
          const next = list.map((id) => (shown.has(id) ? queue.shift()! : id));
          if (next.every((id, i) => id === list[i])) return s;
          return {
            rightPanelPanes: { ...s.rightPanelPanes, [workspaceId]: next },
          };
        }),

      setRightPanelWidth: (width) =>
        set({
          rightPanelWidth:
            width === null
              ? null
              : Math.max(
                  RIGHT_PANEL_MIN_WIDTH,
                  Math.min(RIGHT_PANEL_MAX_STORED_WIDTH, width),
                ),
        }),

      resetRightPanelWidth: () => set({ rightPanelWidth: null }),

      setSidebarWidth: (width) => set({ sidebarWidth: width }),

      setSidebarOpen: (open) => set({ sidebarOpen: open }),

      setRightPanelRowWidth: (width) =>
        set((state) =>
          state.rightPanelRowWidth === width
            ? state
            : { rightPanelRowWidth: width },
        ),

      toggleRightPanelMaximized: (workspaceId) =>
        set((state) => {
          const open = (state.rightPanelTabs[workspaceId] ?? null) !== null;
          if (!open) return state;
          return { rightPanelMaximized: !state.rightPanelMaximized };
        }),

      setWorkspaceDetailsMode: (mode) =>
        set((state) =>
          state.workspaceDetailsMode === mode
            ? state
            : { workspaceDetailsMode: mode, workspaceDetailsPopoverOpen: false },
        ),
      setWorkspaceDetailsPopoverOpen: (open) =>
        set({ workspaceDetailsPopoverOpen: open }),
      setWorkspaceDetailsHosted: (hosted) =>
        set({ workspaceDetailsHosted: hosted }),
      toggleWorkspaceDetails: () =>
        set((state) =>
          state.workspaceDetailsMode === "pinned"
            ? { workspaceDetailsOpen: !state.workspaceDetailsOpen }
            : { workspaceDetailsPopoverOpen: !state.workspaceDetailsPopoverOpen },
        ),

      setShowNewWorkspaceDialog: (show, projectDir = null) =>
        set({
          showNewWorkspaceDialog: show,
          newWorkspaceProjectDir: show ? (projectDir ?? null) : null,
          newWorkspaceDraft: null,
        }),

      setShowSettings: (show, section = null) => {
        moveFocusForSettings(get().showSettings, show);
        set((state) => ({
          showSettings: show,
          settingsSection: show ? (section ?? null) : null,
          pendingPluginSettingsSelection: null,
          settingsNavigationVersion: state.settingsNavigationVersion + 1,
        }));
      },
      openPluginSettings: (installationId = null) => {
        moveFocusForSettings(get().showSettings, true);
        set((state) => ({
          showSettings: true,
          settingsSection: "plugins",
          pendingPluginSettingsSelection: installationId,
          settingsNavigationVersion: state.settingsNavigationVersion + 1,
        }));
      },
      requestNewPreset: () => {
        moveFocusForSettings(get().showSettings, true);
        set({
          showSettings: true,
          settingsSection: "presets",
          pendingPresetCreate: true,
        });
      },
      clearPendingPresetCreate: () => set({ pendingPresetCreate: false }),
      setShowAutomations: (show) =>
        set(show ? { ...NO_UTILITY_PAGE, showAutomations: true } : { showAutomations: false }),
      setShowDevices: (show) =>
        set(show ? { ...NO_UTILITY_PAGE, showDevices: true } : { showDevices: false }),
      setShowUsage: (show) =>
        set(show ? { ...NO_UTILITY_PAGE, showUsage: true } : { showUsage: false }),
      setShowPullRequests: (show, select = null) =>
        set({
          ...(show ? NO_UTILITY_PAGE : {}),
          showPullRequests: show,
          pendingPrSelection: show ? select : null,
        }),
      setShowPluginPage: (id) =>
        set(id ? { ...NO_UTILITY_PAGE, showPluginPage: id } : { showPluginPage: null }),
      closeUtilityPages: () =>
        set((state) =>
          selectUtilityPage(state) === null ? state : NO_UTILITY_PAGE,
        ),
      clearPendingPrSelection: () => set({ pendingPrSelection: null }),
      markPrBadgeSeen: (keys) =>
        set((state) => ({
          prBadgeSeen: [...new Set([...state.prBadgeSeen, ...keys])],
        })),
      requestRenameWorkspace: (workspaceId) =>
        set({ renameWorkspaceId: workspaceId }),
      closeRenameWorkspace: () => set({ renameWorkspaceId: null }),
      setShowFileSearch: (show, target = "editor") =>
        set({
          showFileSearch: show,
          fileSearchTarget: show ? target : "editor",
        }),
      setShowContentSearch: (show) => set({ showContentSearch: show }),

      addPendingWorkspace: (pw) =>
        set((s) => ({ pendingWorkspaces: [...s.pendingWorkspaces, pw] })),

      removePendingWorkspace: (id) =>
        set((s) => ({
          pendingWorkspaces: s.pendingWorkspaces.filter((pw) => pw.id !== id),
        })),

      failPendingWorkspace: (id, error) =>
        set((s) => ({
          pendingWorkspaces: s.pendingWorkspaces.map((pw) =>
            pw.id === id
              ? { ...pw, status: "failed" as const, errorMessage: error }
              : pw,
          ),
        })),

      reopenPendingWorkspace: (id) =>
        set((s) => {
          const pw = s.pendingWorkspaces.find((p) => p.id === id);
          if (!pw) return s;
          if (!pw.draft) {
            return {
              pendingWorkspaces: s.pendingWorkspaces.filter((p) => p.id !== id),
            };
          }
          return {
            showNewWorkspaceDialog: true,
            newWorkspaceProjectDir: pw.draft.projectDir,
            newWorkspaceDraft: pw.draft,
          };
        }),

      setLastSelectedAgentId: (id) => set({ lastSelectedAgentId: id }),

      setLastModelSelection: (family, selection) =>
        set((s) => ({
          lastModelSelections: {
            ...s.lastModelSelections,
            [family]: selection,
          },
        })),

      setShowCommandPalette: (show) => set({ showCommandPalette: show }),
      toggleCommandPalette: () =>
        set((s) => ({ showCommandPalette: !s.showCommandPalette })),
      setShowShortcutsSheet: (show) => set({ showShortcutsSheet: show }),
      requestOpenLauncher: () =>
        set((s) => ({ launcherOpenRequest: s.launcherOpenRequest + 1 })),

      openCommandPaletteWith: (query) =>
        set({ commandPaletteQuery: query, showCommandPalette: true }),
      takeCommandPaletteQuery: () => {
        const { commandPaletteQuery } = get();
        if (commandPaletteQuery !== null) set({ commandPaletteQuery: null });
        return commandPaletteQuery;
      },

      openThemeStudio: (request) => set({ themeStudio: request }),
      closeThemeStudio: () => set({ themeStudio: null }),

      setAddProjectSheet: (tab) => set({ addProjectSheet: tab }),

      setProjectsLocation: (dir) =>
        set((s) =>
          isRemoteClient()
            ? {
                remoteProjectsLocations: {
                  ...s.remoteProjectsLocations,
                  [remoteViewHost()]: dir,
                },
              }
            : { projectsLocation: dir },
        ),

      setOnboardingProjectDir: (dir) =>
        set((s) =>
          dir === null
            ? { onboardingProjectDir: null, hasSeenOnboarding: true }
            : {
                onboardingProjectDir: dir,
                hasSeenOnboarding: s.hasSeenOnboarding,
              },
        ),

      setSidebarToggleFn: (fn) => set({ sidebarToggleFn: fn }),

      requestExpandProject: (projectPath) =>
        set({ expandProjectRequest: projectPath }),

      clearExpandProjectRequest: (projectPath) =>
        set((s) =>
          s.expandProjectRequest === projectPath
            ? { expandProjectRequest: null }
            : s,
        ),

      requestEnterSubagent: (threadId, subagentId, childId) =>
        set((s) => ({
          subagentEnterRequest: {
            threadId,
            subagentId,
            ...(childId ? { childId } : {}),
            nonce: (s.subagentEnterRequest?.nonce ?? 0) + 1,
          },
        })),

      clearSubagentEnterRequest: () => set({ subagentEnterRequest: null }),

      setSubagentsHistoryOpen: (open) => set({ subagentsHistoryOpen: open }),

      dismissSubagentAttention: (id) =>
        set((s) =>
          s.dismissedSubagentAttention.includes(id)
            ? s
            : {
                dismissedSubagentAttention: [
                  ...s.dismissedSubagentAttention,
                  id,
                ].slice(-MAX_DISMISSED_SUBAGENTS),
              },
        ),
    }),
    {
      name: "codemux-ui",
      version: 2,
      partialize: (state) => ({
        rightPanelTabs: state.rightPanelTabs,
        rightPanelLastTabs: state.rightPanelLastTabs,
        rightPanelPanes: state.rightPanelPanes,
        rightPanelDismissedPanes: state.rightPanelDismissedPanes,
        sidebarWidth: state.sidebarWidth,
        sidebarOpen: state.sidebarOpen,
        rightPanelWidth: state.rightPanelWidth,
        lastSelectedAgentId: state.lastSelectedAgentId,
        lastModelSelections: state.lastModelSelections,
        hasSeenOnboarding: state.hasSeenOnboarding,
        firstRunDone: state.firstRunDone,
        projectsLocation: state.projectsLocation,
        remoteProjectsLocations: state.remoteProjectsLocations,
        dismissedSubagentAttention: state.dismissedSubagentAttention,
        workspaceDetailsOpen: state.workspaceDetailsOpen,
      }),
      migrate: (persistedState, version) => {
        const state = persistedState as {
          rightPanelTabs?: Record<string, string | null>;
          rightPanelWidth?: number;
        };
        if (version < 2 && state) delete state.rightPanelWidth;
        if (version >= 1) return persistedState;
        if (state?.rightPanelTabs) {
          const migrated: Record<string, string | null> = {};
          for (const [wsId, tab] of Object.entries(state.rightPanelTabs)) {
            migrated[wsId] = tab === "pr" ? "review" : tab;
          }
          state.rightPanelTabs = migrated;
        }
        return state;
      },
    },
  ),
);

export function selectProjectsLocation(s: UIStore): string | null {
  return isRemoteClient()
    ? (s.remoteProjectsLocations[remoteViewHost()] ?? null)
    : s.projectsLocation;
}
