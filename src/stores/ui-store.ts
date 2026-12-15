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

/** Panes the right-panel deck can host that aren't tied to a file path. */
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

/**
 * The panel is open but no pane is selected — the surface picker.
 *
 * `rightPanelTabs[ws] === null` has always meant "collapsed", so "open and
 * empty" needed a third value rather than a second boolean: every caller
 * already reads `!== null` as *is the panel on screen*, and they all stay
 * correct. It is deliberately **not** a registry pane — it never enters
 * `rightPanelPanes`, never grows a tab, and resolves to the pane the panel
 * was collapsed from (`rightPanelLastTabs`) when that pane is still open,
 * else to the first open pane if there is one (see `right-panel.tsx`), so
 * activating it is also the honest "just open the panel to whatever it was
 * showing" request.
 */
export const RIGHT_PANEL_EMPTY = "empty";

/** Tabs of the Add project sheet. */
export type AddProjectTab = "open" | "clone" | "new";

/** What the Theme Studio should open on — one of its two tabs, or an
 *  existing custom theme to reopen. */
export type ThemeStudioRequest =
  { mode: "generate"; copyTheme?: import("@/lib/themes").ThemeDefinition } | { mode: "import" } | { editThemeId: string };

/** A pane id in the right-panel deck. `doc:<absolute path>` panes are
 *  opened per file, so the id carries its own payload — that keeps the
 *  open-pane list a plain, persistable string array. */
export type RightPanelTab =
  RightPanelCorePane | `subagent:${string}:${string}` | `doc:${string}` | `plugin:${string}:${string}` | typeof RIGHT_PANEL_EMPTY;

/** The deck a workspace starts with. Matches the three panes that were
 *  always-present tabs before the deck existed, so an upgrade is a no-op
 *  for anyone who never opens the `+` menu. */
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
    // Replace the workspace's subagent tab in place and prune older tabs
    // left in the saved deck.
    const index = list.findIndex((id) => id.startsWith("subagent:"));
    const next = list.filter((id) => !id.startsWith("subagent:"));
    next.splice(index < 0 ? next.length : index, 0, pane);
    return next;
  }
  return list.includes(pane) ? [...list] : [...list, pane];
}

/** Is this workspace's agent browser session currently hosted by the deck? */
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
  /** The pane each workspace was showing when its panel was last collapsed.
   *  Opening on {@link RIGHT_PANEL_EMPTY} comes back here (if the pane is
   *  still in the deck) instead of landing on the first tab. */
  rightPanelLastTabs: Record<string, RightPanelTab>;
  /** Ordered open panes per workspace. Absent ⇒ {@link DEFAULT_RIGHT_PANEL_PANES}. */
  rightPanelPanes: Record<string, RightPanelTab[]>;
  /** Availability-gated panes (tasks, orchestration, subagents) auto-open
   *  when their data appears. Closing one records it here so the auto-open
   *  effect doesn't immediately put it back. Reopening clears the record. */
  rightPanelDismissedPanes: Record<string, RightPanelTab[]>;
  /** Left sidebar width in px, as last dragged. Persisted — lives here
   *  rather than in `SidebarProvider` because full-screen pages (Settings,
   *  Automations, …) unmount the provider. Clamped by the provider. */
  sidebarWidth: number;
  /** Left sidebar expanded (true) or collapsed to the icon rail. Persisted
   *  next to its width so the two halves of one preference survive a
   *  restart together. */
  sidebarOpen: boolean;
  /** The panel width the user dragged to, or `null` until they do — the
   *  panel then opens at a window-relative default. See
   *  `resolveRightPanelWidth` in `@/lib/right-panel-width`. */
  rightPanelWidth: number | null;
  /** Measured width of the row the panel shares with the workspace content
   *  (`workspace-main.tsx` owns the measurement). Runtime-only, never
   *  persisted, `0` until first layout.
   *
   *  This is the one fact the panel's real width limit depends on, so it is
   *  published rather than re-derived: `rightPanelWidth` is the width the
   *  *user asked for* and can exceed what currently fits, and anything that
   *  has to line up with the panel's rendered edge (the title bar's
   *  floating band) or offer its maximum (the expand toggle) needs this to
   *  clamp against. See `@/lib/right-panel-width`. */
  rightPanelRowWidth: number;
  /**
   * Full-expand: the panel takes the entire content row and the workspace
   * column collapses to zero width beside it (it stays mounted — terminals
   * and scroll positions survive).
   *
   * Deliberately **not persisted** and deliberately **not a width**. The
   * stored `rightPanelWidth` is left untouched while this is on, so
   * restoring is exact and free — there is no previous-width bookkeeping to
   * get out of sync. Closing the panel clears it (see `setRightPanelTab`),
   * so the app can never boot into a maximized panel over a hidden chat.
   */
  rightPanelMaximized: boolean;
  /** Whether the pinned Workspace details card (run, editor, git, agents)
   *  is shown. On by default; persisted, so closing it sticks. */
  workspaceDetailsOpen: boolean;
  /** How the card fits right now: pinned beside the chat lane, or — when
   *  the workspace column is too narrow for both — a popover. Published by
   *  the title bar from its geometry. Transient. */
  workspaceDetailsMode: "pinned" | "popover";
  /** The popover form's open state. Transient: a narrow window never boots
   *  with a card over the transcript. */
  workspaceDetailsPopoverOpen: boolean;
  /** The card's host is mounted, i.e. the card can be shown at all. The
   *  toggle shortcut is a no-op otherwise. Transient. */
  workspaceDetailsHosted: boolean;
  /** Where the file-search dialog should open its pick: a main-area editor
   *  tab (the historic behavior) or a right-panel doc pane. */
  fileSearchTarget: "editor" | "right-panel";
  showNewWorkspaceDialog: boolean;
  newWorkspaceProjectDir: string | null;
  /** Form contents the dialog restores on open, set only when reopening a
   *  failed create. Any other open or close clears it. Not persisted. */
  newWorkspaceDraft: NewWorkspaceDraft | null;
  showSettings: boolean;
  settingsSection: string | null;
  settingsNavigationVersion: number;
  /** One-shot installation selection for plugin settings. Never persisted. */
  pendingPluginSettingsSelection: string | null;
  /** Set to request creating a new preset and opening its editor. The
   *  Presets settings view consumes and clears it. Not persisted. */
  pendingPresetCreate: boolean;
  showAutomations: boolean;
  showDevices: boolean;
  showPullRequests: boolean;
  showUsage: boolean;
  /** A plugin page (`<pluginId>:<localId>`), opened by host.openPage. */
  showPluginPage: string | null;
  /** A pull request the page should select as it opens — set by the
   *  palette or a link, consumed and cleared by the page. `url` is where
   *  a link came from, so the page can hand it to the browser if the
   *  host turns out not to know that number. Not persisted. */
  pendingPrSelection: { projectRoot: string; number: number; url?: string } | null;
  /** Rows the badge has already shown the user. Keys, not a count, so a
   *  poll that re-reports the same review request doesn't re-raise a
   *  badge that was just cleared. Transient by design: a fresh session
   *  should tell you what is waiting. */
  prBadgeSeen: string[];
  /** Workspace targeted by the app-level rename dialog. Transient: menus
   *  unmount as soon as their item is chosen, so the request lives here and
   *  the dialog can stay mounted above every workspace surface. */
  renameWorkspaceId: string | null;
  showFileSearch: boolean;
  showContentSearch: boolean;
  pendingWorkspaces: PendingWorkspace[];
  lastSelectedAgentId: string | null;
  /** Last model + reasoning choice per agent family (`claude`, `codex`,
   *  `opencode`, `gemini`), so reopening the New Workspace dialog
   *  restores the user's pick instead of resetting to Default. */
  lastModelSelections: Record<string, ModelSelection>;
  showCommandPalette: boolean;
  /**
   * Seed text the palette should open with, consumed once on mount.
   *
   * The theme picker lives behind a query (`⌘K → theme`), so the surfaces
   * that mean "let me change the theme" — Settings ▸ Appearance's Change
   * button — have to hand the palette the word rather than reimplement the
   * list. Transient; never persisted.
   */
  commandPaletteQuery: string | null;
  /** The read-only shortcuts cheat sheet that layers over whatever is open.
   *  Rebinding stays on Settings ▸ Shortcuts. Not persisted. */
  showShortcutsSheet: boolean;
  /** Bumped by the `openLauncher` keybind; the mounted `+` launcher opens
   *  when it changes. A counter rather than a flag, so the launcher never
   *  has to clear it and a remount never replays an old request. */
  launcherOpenRequest: number;
  setShowShortcutsSheet: (show: boolean) => void;
  requestOpenLauncher: () => void;
  /**
   * Theme Studio request, or null while it is closed. `"generate"` and
   * `"import"` open the two tabs the palette's last two rows point at; a
   * `{ editThemeId }` request reopens a saved custom theme.
   * Transient; never persisted.
   */
  themeStudio: ThemeStudioRequest | null;
  /** Local import overlay; transient, never persisted. */
  showLocalSessionImport: boolean;
  localSessionImportOfferDismissed: boolean;
  dismissLocalSessionImportOffer: () => void;
  setShowLocalSessionImport: (show: boolean) => void;
  /** Open tab of the Add project sheet, or null while it is closed.
   *  Transient; never persisted. */
  addProjectSheet: AddProjectTab | null;
  /** Folder the user picked for new and cloned projects on this desktop.
   *  Null means the default, `~/Projects`. Persisted so the choice sticks.
   *  Read it through {@link selectProjectsLocation}. */
  projectsLocation: string | null;
  /** The same choice per remote host. Web clients share one origin, and so
   *  this storage, across hosts, and a folder on one host means nothing on
   *  another. Keyed by {@link remoteViewHost}. */
  remoteProjectsLocations: Record<string, string>;
  onboardingProjectDir: string | null;
  hasSeenOnboarding: boolean;
  /** Whether this device is past its first run: a project has been open
   *  here. Ends the agent status line and the Connect an agent card for
   *  good, across restarts and closing every workspace. Persisted. */
  firstRunDone: boolean;
  /** Callback ref set by AppShell after SidebarProvider mounts */
  sidebarToggleFn: (() => void) | null;
  /** One-shot request to expand a specific project group by path. Set by the
   *  "Needs you" strip before it scrolls to a blocked row (a row inside a
   *  collapsed group isn't in the DOM, so the jump would otherwise no-op).
   *  {@link SidebarProjectsView} consumes it — expands + persists
   *  — and clears it. Transient (not persisted). */
  expandProjectRequest: string | null;
  /** One-shot request to drill into a subagent in the chat transcript,
   *  raised by the right panel's Subagents pane. The matching
   *  {@link AgentChatPane} consumes it (the drill-in is that pane's own
   *  state) and clears it. Transient — never persisted. */
  subagentEnterRequest: {
    threadId: string;
    subagentId: string | null;
    childId?: string;
    nonce: number;
  } | null;
  /** Whether the Subagents pane is showing its History sub-view instead of
   *  the live list. A view mode, not a preference — a new session should
   *  open on what is running now, so this is never persisted. */
  subagentsHistoryOpen: boolean;
  /** Subagent ids whose failure card the user has waved off. Failures hold
   *  the pane until acknowledged, and the cards are rebuilt from persisted
   *  chat history, so the acknowledgement is persisted too (newest
   *  `MAX_DISMISSED_SUBAGENTS` kept) or every restart would re-raise them. */
  dismissedSubagentAttention: string[];

  getRightPanelTab: (workspaceId: string) => RightPanelTab | null;
  /** Activate a pane. Also opens it (and clears any dismissal) so every
   *  legacy caller — the titlebar toggle, the command palette, the
   *  in-thread "Open tasks"/"Open orchestration" links — lands on a tab
   *  that's actually in the strip. */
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
  /** Open a pane in the background (no focus change) — used by the
   *  availability auto-open for tasks/orchestration/subagents. */
  addRightPanelPane: (workspaceId: string, pane: RightPanelTab) => void;
  closeRightPanelPane: (workspaceId: string, pane: RightPanelTab) => void;
  /** Forget panes in every workspace, as if they had never been opened:
   *  no dismissal is recorded and an active one hands focus to its
   *  neighbour. Used when a plugin is removed, which is the only time its
   *  saved pane preferences go away (turning it off only hides them). */
  forgetRightPanelPanes: (forget: (pane: RightPanelTab) => boolean) => void;
  /** Drag-to-reorder from the deck's tab strip. `order` is the strip's new
   *  order — which may be only the *visible* subset of the open panes,
   *  since availability-gated panes drop out of the strip while their
   *  data is absent. Hidden panes keep their slots. */
  reorderRightPanelPanes: (
    workspaceId: string,
    order: readonly RightPanelTab[],
  ) => void;
  setSidebarWidth: (width: number) => void;
  setSidebarOpen: (open: boolean) => void;
  setRightPanelWidth: (width: number | null) => void;
  /** Back to the window-relative default (`null`), as if never dragged. */
  resetRightPanelWidth: () => void;
  setRightPanelRowWidth: (width: number) => void;
  /** Toggle full-expand. No-op while the panel is collapsed. */
  toggleRightPanelMaximized: (workspaceId: string) => void;
  setWorkspaceDetailsMode: (mode: "pinned" | "popover") => void;
  setWorkspaceDetailsPopoverOpen: (open: boolean) => void;
  setWorkspaceDetailsHosted: (hosted: boolean) => void;
  /** Show/hide the card in whichever form it currently takes. */
  toggleWorkspaceDetails: () => void;
  setShowNewWorkspaceDialog: (
    show: boolean,
    projectDir?: string | null,
  ) => void;
  setShowSettings: (show: boolean, section?: string | null) => void;
  openPluginSettings: (installationId?: string | null) => void;
  /** Open Settings ▸ Presets and request creating a new preset. */
  requestNewPreset: () => void;
  /** Clear the pending-create request after the settings view handles it. */
  clearPendingPresetCreate: () => void;
  setShowAutomations: (show: boolean) => void;
  setShowDevices: (show: boolean) => void;
  setShowUsage: (show: boolean) => void;
  /** Leave whichever utility page is open (Automations, Devices, Pull
   *  requests, Usage) and return to the workspace underneath it. */
  closeUtilityPages: () => void;
  setShowPluginPage: (id: string | null) => void;
  /** Open the Pull Requests page, optionally on a given pull request. */
  setShowPullRequests: (
    show: boolean,
    select?: { projectRoot: string; number: number; url?: string } | null,
  ) => void;
  clearPendingPrSelection: () => void;
  /** Mark what the badge was counting as seen — called when the page
   *  opens, with the keys that were on it. */
  markPrBadgeSeen: (keys: string[]) => void;
  requestRenameWorkspace: (workspaceId: string) => void;
  closeRenameWorkspace: () => void;
  setShowFileSearch: (show: boolean, target?: "editor" | "right-panel") => void;
  setShowContentSearch: (show: boolean) => void;
  addPendingWorkspace: (pw: PendingWorkspace) => void;
  removePendingWorkspace: (id: string) => void;
  failPendingWorkspace: (id: string, error: string) => void;
  /** Drop a pending row and, when it carries a draft, reopen the New
   *  Workspace dialog with that draft so the user can fix and retry. */
  reopenPendingWorkspace: (id: string) => void;
  setLastSelectedAgentId: (id: string | null) => void;
  setLastModelSelection: (family: string, selection: ModelSelection) => void;
  setShowCommandPalette: (show: boolean) => void;
  toggleCommandPalette: () => void;
  /** Open the palette pre-filled with `query` (see {@link commandPaletteQuery}). */
  openCommandPaletteWith: (query: string) => void;
  /** Read-and-clear the seed query, so reopening the palette starts empty. */
  takeCommandPaletteQuery: () => string | null;
  openThemeStudio: (request: ThemeStudioRequest) => void;
  closeThemeStudio: () => void;
  setAddProjectSheet: (tab: AddProjectTab | null) => void;
  /** Remember `dir` for this desktop, or for the remote host in view. */
  setProjectsLocation: (dir: string) => void;
  setOnboardingProjectDir: (dir: string | null) => void;
  setSidebarToggleFn: (fn: (() => void) | null) => void;
  /** Ask the project group at `projectPath` to expand (see
   *  {@link expandProjectRequest}). */
  requestExpandProject: (projectPath: string) => void;
  /** Clear the pending expand request, but only if it still targets
   *  `projectPath` — so a newer request for a different group isn't clobbered
   *  by a stale consumer. */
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

/** Only the latest wave's failures can raise a card, so a short memory of
 *  dismissals is enough and keeps the persisted list from growing forever. */
const MAX_DISMISSED_SUBAGENTS = 200;

/** Settings' search field (in its left nav), where opening Settings lands. */
export const SETTINGS_SEARCH_SELECTOR = 'input[aria-label="Search settings"]';

/** What had focus when Settings opened. Settings replaces the whole shell,
 *  so focus would otherwise land on <body> both ways. */
let settingsFocusOrigin: HTMLElement | null = null;

/** Call with Settings' visibility before and after a change. Opening lands
 *  in the settings search (not on touch screens, where it would raise the
 *  keyboard); closing hands focus back to where it was, or to the composer. */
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
        // Collapsing is its own action (it has a backend consequence, see
        // `collapseRightPanel`); route it there rather than duplicating the
        // rule at every call site that happens to pass `null`.
        if (tab === null) {
          get().collapseRightPanel(workspaceId);
          return;
        }
        set((s) => {
          const list =
            s.rightPanelPanes[workspaceId] ?? DEFAULT_RIGHT_PANEL_PANES;
          // The picker sentinel is "open to whatever it was showing": a
          // collapsed panel comes back on the pane it was collapsed from,
          // provided that pane is still in the deck. It is a view state,
          // not a pane — it must never join the deck or clear a dismissal.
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
        // A collapsed panel is not a surface. Leaving the session docked
        // would tell the backend the user can see a browser they can't: the
        // pane gate would keep believing it is surfaced, so the agent would
        // neither split a pane for it nor raise the background chip, and the
        // browser would be invisible *and* unrevealable until the panel came
        // back. `dismissed: false` — collapsing the panel is not "close this
        // browser", so the agent may still surface it, the tab stays in the
        // deck, and re-opening the panel re-docks it.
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
            // Collapsing always drops full-expand: a maximized panel that is
            // no longer on screen would leave the workspace column at zero
            // width with nothing beside it.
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

      // Closing the active pane hands focus to its neighbour; closing the
      // last one lands on the surface picker ({@link RIGHT_PANEL_EMPTY})
      // rather than collapsing the whole panel. Closing a tab and losing the
      // column it lived in are different requests — the panel toggle in the
      // titlebar is still the way to collapse.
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
          // Walk the current list and refill only the slots the strip
          // showed, in the strip's new order; unknown ids are dropped.
          const next = list.map((id) => (shown.has(id) ? queue.shift()! : id));
          if (next.every((id, i) => id === list[i])) return s;
          return {
            rightPanelPanes: { ...s.rightPanelPanes, [workspaceId]: next },
          };
        }),

      // Stores the width the user asked for, bounded only for sanity. The
      // limit that depends on the current window — "at most 75% of the
      // content row, and always leave room for the chat" — is applied where
      // that row can actually be measured (`workspace-main.tsx`), so a
      // panel sized on a wide monitor survives a session on a narrow one
      // instead of being permanently clipped down to it.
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
      // Utility pages share the main area beside the sidebar, so opening
      // one replaces whichever other one was showing.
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

      // The failed row stays until a retry from the dialog replaces it (see
      // `runCreate`), so closing the reopened dialog never loses the draft.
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

      // Deliberately does NOT close Settings. Settings is a full-screen
      // destination, so this used to have to leave it for the palette to
      // mount at all — which meant Change ejected you from Appearance, and
      // Esc out of the studio landed you on the home screen. `SettingsView`
      // now mounts its own `CommandPalette`, so the palette (and the studio
      // opened from it) layers over Settings and Esc returns you to the page
      // you were on.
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
      // v0 → v1: the right-panel tab id `"pr"` was renamed to `"review"`
      // when the panel itself was renamed (Phase 3). Rewrite any persisted
      // values so users keep their active tab on upgrade instead of having
      // it silently fall back to the default.
      //
      // v1 → v2: drop the saved panel width, for the same reason the
      // SQLite copy moved to a new key (see `RIGHT_PANEL_WIDTH_UI_KEY`).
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

/** The folder picked for new and cloned projects where they will be made:
 *  this desktop's choice, or the remote host in view's. Null means the
 *  default, `~/Projects`. */
export function selectProjectsLocation(s: UIStore): string | null {
  return isRemoteClient()
    ? (s.remoteProjectsLocations[remoteViewHost()] ?? null)
    : s.projectsLocation;
}
