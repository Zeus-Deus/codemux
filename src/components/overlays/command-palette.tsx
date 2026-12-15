import { Kbd } from "@/components/ui/kbd";
import { useMobileNavigationStore } from "@/stores/mobile-navigation-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { ScrollEdgeFade, useScrollEdges } from "@/components/ui/scroll-edge-fade";
import { useContributions } from "@/contrib/react/use-contributions";
import { PALETTE_AREA } from "@/sdk/areas";
import type { PaletteCommandData } from "@/sdk/host";
import { pluginLabel, pluginIdOf } from "@/contrib/attribution";
import { reportPluginError } from "@/contrib/activation";
import { usePluginThemes, withPluginThemes } from "@/contrib/themes";
import { Puzzle } from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Command as CommandPrimitive } from "cmdk";
import {
  AlarmClock,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bot,
  CalendarClock,
  Check,
  CircleAlert,
  ClipboardPaste,
  Code,
  Columns2,
  Copy,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Globe,
  Import,
  GitPullRequest,
  MonitorSmartphone,
  Keyboard,
  LayoutGrid,
  ListTree,
  Maximize2,
  MessageSquareText,
  Palette,
  PanelLeft,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  SplitSquareHorizontal,
  SplitSquareVertical,
  Square,
  SquareMenu,
  Terminal,
  UserRound,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { CommandDialog } from "@/components/ui/command";
import {
  ThemeAnsiDots,
  ThemeCoins,
  ThemeSchemeBadge,
} from "@/components/settings/theme-swatches";
import { ProjectTag } from "@/components/ui/project-tag";
import { StatusIndicator } from "@/components/ui/status-indicator";
import {
  selectActiveWorkspaceId,
  useAppStore,
  useHomeDir,
  useProjectGroupedWorkspaces,
  type ProjectGroup,
} from "@/stores/app-store";
import { useHosts } from "@/stores/hosts-store";
import { useUIStore } from "@/stores/ui-store";
import { useSidebarInboxStore } from "@/stores/sidebar-inbox-store";
import {
  formatElapsed,
  useSidebarDensityStore,
} from "@/stores/sidebar-density-store";
import { useProjectAppearance } from "@/components/layout/use-project-appearance";
import { useCoarseClock } from "@/lib/use-coarse-clock";
import {
  getWorkspaceStatus,
  STATUS_LABEL,
} from "@/lib/pane-status";
import { shortenPath } from "@/lib/shorten-path";
import { cn } from "@/lib/utils";
import { providerRef, resolveProvider } from "@/lib/source-control";
import { rowKey, type PrRow } from "@/lib/pr-overview";
import { usePrOverview } from "@/lib/pr-overview-query";
import {
  createBrowserPane,
  cyclePane,
  getPresets,
  agentChatSearch,
  openInEditor,
  reloadInterface,
  setPresetBarVisible,
  type AgentChatSearchResult,
} from "@/tauri/commands";
import { ensureEditorsDetected } from "@/stores/editor-discovery-store";
import { COPY_FAILED_MESSAGE, copyToClipboard } from "@/lib/clipboard";
import {
  findRunningAgent,
  stopRunningAgent,
  type RunningAgent,
} from "@/lib/agent-chat/stop-running-agent";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { useCanImportLocalSessions } from "@/components/chat/LocalSessionImportEntry";
import { dispatch } from "@/hooks/use-keyboard-shortcuts";
import { useResolvedKeybinds } from "@/hooks/use-resolved-keybinds";
import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";
import {
  applyTheme,
  BUILT_IN_THEMES,
  parseCustomThemes,
  type ThemeDefinition,
} from "@/lib/themes";
import { useSyncedSettingsStore } from "@/stores/synced-settings-store";
import { useAppTheme, setThemeSource } from "@/hooks/use-app-theme";
import { OMARCHY_THEME_ID } from "@/lib/omarchy-theme";
import { openConversationSearchResult } from "@/lib/agent-chat/conversation-search";
import type { ActivePaneStatus, WorkspaceSnapshot } from "@/tauri/types";
import {
  COMMAND_MODE_PREFIX,
  PR_MODE_PREFIX,
  commandSearchText,
  compareWorkspaceOrder,
  demoteCurrentWorkspace,
  groupCountLabel,
  parsePaletteQuery,
  prModeEmptyState,
  previewedThemeId,
  pushRecentCommand,
  type PrModeEmptyState,
  rankByQuery,
  rankPalettePrs,
  resultCountLabel,
  rankThemeGroup,
  themeRowValue,
  workspacePathText,
  workspaceRowBranch,
  workspaceSearchText,
} from "./command-palette-model";
import { Spinner } from "@/components/ui/spinner";
import { useFeatureFlags } from "@/stores/feature-flags";
import { useAuthStore } from "@/stores/auth-store";
import { settingsSectionsFor } from "@/lib/settings-sections";
import { settingsPagesForQuery } from "@/lib/settings-search";
import { KeyHint } from "@/components/ui/key-hint";
import { formatKeyCombo } from "@/components/ui/menu-chrome";
import { toast, reportFailure } from "@/lib/toast";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Resting caps. The palette is a jump list, not a browser: without a query it
 *  shows the handful of things you're most likely to want, and searching opens
 *  it up. Whatever is hidden is reported in the group header count, never
 *  silently dropped. */
const WORKSPACE_CAP_RESTING = 8;
const WORKSPACE_CAP_SEARCH = 24;
const PROJECT_CAP_RESTING = 4;
const PROJECT_CAP_SEARCH = 8;

/** Kept out of the render so the synced-settings selector below is referentially
 *  stable while the store has no appearance blob yet. */
const EMPTY_THEME_PAYLOADS: unknown[] = [];

const RECENT_COMMANDS_KEY = "codemux.commandPalette.recentCommands";

/** Whether some word of `text` starts with `needle` ("sett" → "Settings ·
 *  General"), as opposed to the needle merely appearing as a subsequence. */
function hasWordPrefix(text: string, needle: string): boolean {
  const words = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const prefix = words(needle);
  return prefix !== "" && ` ${words(text)}`.includes(` ${prefix}`);
}

function readRecentCommands(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(RECENT_COMMANDS_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function writeRecentCommands(ids: string[]) {
  try {
    window.localStorage.setItem(RECENT_COMMANDS_KEY, JSON.stringify(ids));
  } catch {
    // Storage blocked: the Recent group just stays empty.
  }
}

// ── Command catalogue ────────────────────────────────────────────────────

/**
 * A palette command. `actionId` does double duty: it resolves the keybind hint
 * AND, when no explicit `run` is given, routes the command through the same
 * `dispatch()` the global keyboard handler uses — so a shortcut and its
 * palette row can never drift apart.
 */
interface PaletteCommand {
  id: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  /** Hidden search synonyms. */
  keywords?: string;
  /** Keybind-registry action id, for the hint and the default runner. */
  actionId?: string;
  /** Overrides `actionId` dispatch when the action has no keybind entry. */
  run?: (ctx: CommandContext) => void;
  /** Instead of running and closing, refill the palette with this query —
   *  for commands that are really a door into one of its own modes. */
  query?: string;
  /** Hidden when there is no active workspace to act on. */
  requiresWorkspace?: boolean;
  /** Hidden unless this holds for the active workspace's current state. */
  available?: (ctx: CommandContext) => boolean;
  /** Acts on the active workspace itself; listed under "This workspace". */
  workspaceScoped?: boolean;
  /** Hidden where recent chats can't be imported (see `useCanImportLocalSessions`). */
  requiresChatImport?: boolean;
  /** Contributed by a plugin; listed under "Plugins". */
  plugin?: boolean;
}

interface CommandContext {
  mobile: boolean;
  inboxLoaded: boolean;
  workspace: WorkspaceSnapshot | null;
  activePaneId: string | undefined;
  workspaceStatus: ActivePaneStatus | null;
  /** The active workspace sits on the Settled or Snoozed shelf. */
  parked: boolean;
  runningAgent: RunningAgent | null;
  /** Where to land after parking the workspace you are in: the most urgent
   *  other active workspace, or null to stay put. */
  nextWorkspaceId: string | null;
}

/** Same guard as the inbox card's Settle and Snooze: live or blocked work is
 *  never swept out of sight, and a pin is a visibility override that parking
 *  would silently defeat. */
function canPark({ inboxLoaded, workspace, workspaceStatus, parked }: CommandContext): boolean {
  return (
    inboxLoaded &&
    !!workspace &&
    !parked &&
    workspace.pinned_at == null &&
    workspaceStatus !== "working" &&
    workspaceStatus !== "permission"
  );
}

function parkActiveWorkspace(ctx: CommandContext, park: (workspaceId: string) => void) {
  if (!canPark(ctx) || !ctx.workspace || !useSidebarInboxStore.getState().loaded) return;
  park(ctx.workspace.workspace_id);
  if (ctx.nextWorkspaceId) activateWorkspaceInteraction(ctx.nextWorkspaceId).catch(console.error);
}

async function openWorkspaceInEditor(workspace: WorkspaceSnapshot) {
  const editors = await ensureEditorsDetected();
  const preferred = useSyncedSettingsStore.getState().settings?.editor?.default_ide;
  const editor = editors.find((e) => e.id === preferred) ?? editors[0];
  if (!editor) {
    toast.error("No editor found", { description: "Install an editor Codemux can detect, such as VS Code or Zed." });
    return;
  }
  await openInEditor(editor.id, workspace.cwd);
}

/**
 * Commands about the workspace you are in. Most of them have no shortcut and
 * otherwise live only in the sidebar card's hover controls or right-click
 * menu, which is exactly where you are not looking while supervising an agent.
 */
const WORKSPACE_COMMANDS: PaletteCommand[] = ([
  {
    id: "stop-agent",
    label: "Stop agent",
    icon: Square,
    keywords: "interrupt cancel halt abort turn",
    available: (ctx) => ctx.runningAgent !== null,
    run: ({ runningAgent }) => {
      if (runningAgent) void stopRunningAgent(runningAgent);
    },
  },
  { id: "rename-workspace", label: "Rename workspace", icon: Pencil, actionId: "renameWorkspace", keywords: "title name" },
  {
    id: "open-in-editor",
    label: "Open in editor",
    icon: Code,
    keywords: "ide vscode cursor zed code",
    // A remote workspace's path means nothing to an editor on this machine.
    available: ({ workspace }) => !isRemoteClient() && !workspace?.host_id,
    run: ({ workspace }) => {
      if (workspace) void openWorkspaceInEditor(workspace).catch(console.error);
    },
  },
  {
    id: "copy-branch",
    label: "Copy branch name",
    icon: Copy,
    keywords: "git clipboard",
    available: ({ workspace }) => !!workspace?.git_branch,
    run: ({ workspace }) => {
      const branch = workspace?.git_branch;
      if (!branch) return;
      // copyToClipboard falls back to execCommand where navigator.clipboard is
      // missing (the remote web client on a plain-HTTP origin).
      void copyToClipboard(branch).then((ok) =>
        ok
          ? toast.success("Copied branch name", { description: branch })
          : toast.error(COPY_FAILED_MESSAGE),
      );
    },
  },
  {
    id: "open-review",
    label: "Review and pull request",
    icon: GitPullRequest,
    keywords: "pr create merge checks",
    run: ({ workspace }) => {
      if (workspace) useUIStore.getState().setRightPanelTab(workspace.workspace_id, "review");
    },
  },
  {
    id: "settle-workspace",
    label: "Settle workspace",
    icon: Check,
    keywords: "done park archive hide",
    available: canPark,
    run: (ctx) =>
      parkActiveWorkspace(ctx, (id) =>
        useSidebarInboxStore.getState().settle(id, ctx.workspace?.last_active_at ?? undefined),
      ),
  },
  {
    id: "snooze-workspace",
    label: "Snooze for 1 hour",
    icon: AlarmClock,
    keywords: "later park hide remind",
    available: canPark,
    run: (ctx) =>
      parkActiveWorkspace(ctx, (id) =>
        useSidebarInboxStore.getState().snooze(id, Date.now() + 60 * 60 * 1000),
      ),
  },
] satisfies PaletteCommand[]).map((command) => ({ ...command, requiresWorkspace: true, workspaceScoped: true }));

// The phone presents a single pane. Sessions handles tab and split selection
// and confirms closing the specific editor or running job the user chose.
const DESKTOP_CHROME_COMMANDS = new Set([
  "toggle-sidebar", "toggle-sidebar-view", "toggle-workspace-details",
  "toggle-preset-bar", "open-launcher", "toggle-right-panel",
  "split-right", "split-down", "close-pane", "zoom-pane",
  "focus-pane-left", "focus-pane-right", "focus-pane-up", "focus-pane-down",
  "focus-next-pane", "focus-prev-pane", "close-tab", "next-tab", "prev-tab",
  "new-agent",
]);

/** Exported so a test can hold the catalogue to the keybind registry. */
export const PALETTE_COMMANDS: PaletteCommand[] = [
  { id: "open-launcher", label: "Launch an agent…", icon: Bot, actionId: "openLauncher", keywords: "agent chat new start" },
  ...WORKSPACE_COMMANDS,
  // Workspaces & projects
  { id: "new-agent", label: "New agent", icon: Plus, actionId: "newAgent", keywords: "chat thread start" },
  {
    id: "new-workspace-project",
    label: "New workspace in this project",
    icon: Plus,
    actionId: "newWorkspaceInProject",
    requiresWorkspace: true,
  },
  {
    id: "new-workspace",
    label: "Create new workspace",
    icon: Plus,
    keywords: "add new agent chat",
    run: () => useUIStore.getState().setShowNewWorkspaceDialog(true),
  },
  { id: "open-project", label: "Open project…", icon: FolderOpen, actionId: "openProject", keywords: "folder directory" },
  {
    id: "clone-repository",
    label: "Clone repository…",
    icon: GitBranch,
    keywords: "git github url project add",
    run: () => useUIStore.getState().setAddProjectSheet("clone"),
  },
  {
    id: "new-project",
    label: "New project…",
    icon: FolderPlus,
    keywords: "create init empty repository scaffold add",
    run: () => useUIStore.getState().setAddProjectSheet("new"),
  },
  {
    id: "run-dev",
    label: "Run dev command",
    icon: Play,
    actionId: "runDevCommand",
    keywords: "server start npm",
    requiresWorkspace: true,
    available: () => !isRemoteClient(),
  },
  { id: "next-workspace", label: "Next workspace", icon: ArrowRight, actionId: "nextWorkspace" },
  { id: "prev-workspace", label: "Previous workspace", icon: ArrowLeft, actionId: "prevWorkspace" },
  {
    id: "jump-needs-you",
    label: "Jump to a workspace that needs you",
    icon: CircleAlert,
    actionId: "jumpToNeedsYou",
    keywords: "waiting permission attention stuck",
  },

  // Search
  { id: "file-search", label: "Find file by name", icon: Search, actionId: "fileSearch", keywords: "goto open", requiresWorkspace: true },
  { id: "content-search", label: "Search in files", icon: Search, actionId: "contentSearch", keywords: "grep ripgrep find text", requiresWorkspace: true },

  // Panes & tabs
  {
    id: "sessions",
    label: "Switch or close a session",
    icon: MessageSquareText,
    keywords: "tabs panes split new chat terminal",
    requiresWorkspace: true,
    available: ({ mobile }) => mobile,
    run: () => useMobileNavigationStore.getState().setSheet("sessions"),
  },
  {
    id: "workspace-tools",
    label: "Workspace tools",
    icon: LayoutGrid,
    keywords: "panel files changes tasks history subagents",
    requiresWorkspace: true,
    available: ({ mobile }) => mobile,
    run: () => useMobileNavigationStore.getState().setSheet("tools"),
  },
  { id: "split-right", label: "Split pane right", icon: SplitSquareHorizontal, actionId: "splitPaneRight", requiresWorkspace: true },
  { id: "split-down", label: "Split pane down", icon: SplitSquareVertical, actionId: "splitPaneDown", requiresWorkspace: true },
  { id: "close-pane", label: "Close pane", icon: X, actionId: "closePane", requiresWorkspace: true },
  { id: "new-tab", label: "New terminal tab", icon: Terminal, actionId: "newTab", keywords: "shell console", requiresWorkspace: true },
  { id: "close-tab", label: "Close tab", icon: X, actionId: "closeTab", requiresWorkspace: true },
  { id: "reopen-closed-tab", label: "Reopen closed chat", icon: RotateCcw, actionId: "reopenClosedTab", keywords: "restore undo transcript", requiresWorkspace: true },
  { id: "next-tab", label: "Next tab", icon: ArrowRight, actionId: "nextTab", requiresWorkspace: true },
  { id: "prev-tab", label: "Previous tab", icon: ArrowLeft, actionId: "prevTab", requiresWorkspace: true },
  { id: "focus-pane-left", label: "Focus pane left", icon: ArrowLeft, actionId: "focusPaneLeft", requiresWorkspace: true },
  { id: "focus-pane-right", label: "Focus pane right", icon: ArrowRight, actionId: "focusPaneRight", requiresWorkspace: true },
  { id: "focus-pane-up", label: "Focus pane above", icon: ArrowUp, actionId: "focusPaneUp", requiresWorkspace: true },
  { id: "focus-pane-down", label: "Focus pane below", icon: ArrowDown, actionId: "focusPaneDown", requiresWorkspace: true },
  {
    id: "zoom-pane",
    label: "Zoom pane",
    icon: Maximize2,
    actionId: "togglePaneZoom",
    keywords: "maximize fullscreen focus restore split",
    requiresWorkspace: true,
  },
  {
    id: "focus-next-pane",
    label: "Focus next pane",
    icon: LayoutGrid,
    requiresWorkspace: true,
    available: () => !isRemoteClient(),
    run: () => void cyclePane(1).catch(reportFailure("Couldn't focus the next pane")),
  },
  {
    id: "focus-prev-pane",
    label: "Focus previous pane",
    icon: LayoutGrid,
    requiresWorkspace: true,
    available: () => !isRemoteClient(),
    run: () => void cyclePane(-1).catch(reportFailure("Couldn't focus the previous pane")),
  },
  {
    id: "open-browser",
    label: "Open browser",
    icon: Globe,
    keywords: "web preview localhost",
    requiresWorkspace: true,
    run: ({ mobile, workspace, activePaneId }) => {
      if (mobile && workspace) useUIStore.getState().setRightPanelTab(workspace.workspace_id, "browser");
      else if (activePaneId) void createBrowserPane(activePaneId).catch(reportFailure("Couldn't open a browser pane"));
    },
  },

  // View
  { id: "toggle-sidebar", label: "Toggle sidebar", icon: PanelLeft, actionId: "toggleSidebar" },
  { id: "toggle-sidebar-view", label: "Switch sidebar view", icon: ListTree, actionId: "toggleSidebarView", keywords: "activity projects inbox group" },
  { id: "toggle-right-panel", label: "Toggle right panel", icon: Columns2, actionId: "toggleRightPanel", requiresWorkspace: true },
  { id: "toggle-workspace-details", label: "Toggle workspace details", icon: SquareMenu, keywords: "run editor commit branch changes agents", actionId: "toggleWorkspaceDetails", requiresWorkspace: true },
  {
    id: "toggle-preset-bar",
    label: "Toggle preset bar",
    icon: Columns2,
    run: () =>
      void getPresets()
        .then((s) => setPresetBarVisible(!s.bar_visible))
        .catch(reportFailure("Couldn't toggle the preset bar")),
  },
  { id: "zoom-in", label: "Increase interface size", icon: ZoomIn, actionId: "zoomIn", keywords: "zoom bigger larger font scale" },
  { id: "zoom-out", label: "Decrease interface size", icon: ZoomOut, actionId: "zoomOut", keywords: "zoom smaller font scale" },
  { id: "zoom-reset", label: "Reset interface size", icon: RotateCcw, actionId: "zoomReset", keywords: "zoom font scale" },
  {
    id: "change-theme",
    label: "Change theme…",
    icon: Palette,
    keywords: "colors palette appearance dark light",
    query: "theme",
  },
  { id: "shortcuts", label: "Keyboard shortcuts", icon: Keyboard, actionId: "showShortcuts", keywords: "keybinds bindings" },
  {
    id: "automations",
    label: "Automations",
    icon: CalendarClock,
    keywords: "schedule cron recurring routine",
    run: () => {
      const ui = useUIStore.getState();
      ui.setShowSettings(false);
      ui.setShowAutomations(true);
    },
  },
  {
    id: "pull-requests",
    label: "Pull requests",
    icon: GitPullRequest,
    keywords: "pr prs review merge request incoming",
    run: () => useUIStore.getState().setShowPullRequests(true),
  },
  {
    id: "devices",
    label: "Devices",
    icon: MonitorSmartphone,
    keywords: "hosts remote machines sync pull push sweep",
    run: () => useUIStore.getState().setShowDevices(true),
  },
  { id: "settings", label: "Settings", icon: Settings, actionId: "openSettings", keywords: "preferences config" },
  {
    id: "import-recent-chats",
    label: "Import recent chats…",
    icon: Import,
    keywords: "claude code codex sessions history conversations copy",
    requiresChatImport: true,
    run: () => useUIStore.getState().setShowLocalSessionImport(true),
  },
  {
    id: "reload-interface",
    label: "Reload interface",
    icon: RefreshCw,
    // Only for the shortcut hint: the frontend never dispatches this native
    // action, so the row runs the reload itself.
    actionId: "reloadInterface",
    keywords: "refresh recover blank frozen stuck unresponsive ui",
    // A web remote client has no desktop webview of its own, and must never
    // reload the desktop's; its browser tab is the interface there.
    run: () => {
      if (isRemoteClient()) window.location.reload();
      else void reloadInterface().catch(reportFailure("Couldn't reload the interface"));
    },
  },
];

// ── Rows ─────────────────────────────────────────────────────────────────

interface WorkspaceRow {
  kind: "workspace";
  key: string;
  workspace: WorkspaceSnapshot;
  projectName: string;
  projectPath: string;
  status: ActivePaneStatus | null;
  parked: boolean;
  activityAt: number | undefined;
}

interface ProjectRow {
  kind: "project";
  key: string;
  group: ProjectGroup;
  activeCount: number;
}

interface PrPaletteRow {
  kind: "pr";
  key: string;
  row: PrRow;
}

interface CommandRow {
  kind: "command";
  key: string;
  command: PaletteCommand;
  keys: string;
}

interface ThemeRow {
  kind: "theme";
  key: string;
  theme: ThemeDefinition;
}

/** The two studio doors at the foot of the theme list. They are not themes —
 *  nothing previews when they are highlighted — so they carry their own row
 *  shape rather than a nullable field on {@link ThemeRow}. */
interface ThemeStudioRow {
  kind: "theme-studio";
  key: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  open: () => void;
}

export function CommandPalette({ open, onOpenChange }: Props) {
  // The content stays mounted while it animates out, and reopening during
  // that exit reuses it. A fresh body per open keeps the last query from
  // coming back.
  const [openCount, setOpenCount] = useState(0);
  const [prevOpen, setPrevOpen] = useState(open);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) setOpenCount((count) => count + 1);
  }
  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Command palette"
      description="Search workspaces, conversations, projects, and commands."
      // Summoned from the keyboard many times a day, so it fades in at once
      // rather than dropping in.
      motion="quick"
      className="mobile-search-dialog top-24 w-full gap-0 rounded-xl! p-0 sm:max-w-[640px]"
    >
      {/* Radix unmounts dialog content while closed, so the body's stores,
          clock, and avatar loads cost nothing until the palette opens. */}
      <PaletteBody key={openCount} onOpenChange={onOpenChange} />
    </CommandDialog>
  );
}

function PaletteBody({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
  const mobile = useMobileLayout();
  const home = useMobileNavigationStore((s) => s.home);
  const draft = useChatDraftStore((s) => s.activeDraftId);
  const showWorkspaceCommands = !mobile || (!home && !draft);
  // Surfaces that mean "change the theme" hand the palette its own entry
  // query rather than reimplementing the list. Read-and-cleared on mount, so
  // the next plain ⌘K opens empty.
  const [rawQuery, setRawQuery] = useState(
    () => useUIStore.getState().takeCommandPaletteQuery() ?? "",
  );
  const query = useMemo(() => parsePaletteQuery(rawQuery), [rawQuery]);
  // Touch has visible scope buttons. Keep prefixes in the shared query for
  // ranking and keyboard shortcuts, but leave the editable field clean.
  const prefix = mobile && query.mode === "commands" ? COMMAND_MODE_PREFIX
    : mobile && query.mode === "prs" ? PR_MODE_PREFIX : "";
  // Shares its key with the sidebar badge's fetch, so `pr ` is answered
  // from rows that are already loaded rather than a fresh round trip.
  const prOverview = usePrOverview(query.mode === "prs");
  const prOverviewRows = prOverview.rows;
  const listRef = useRef<HTMLDivElement>(null);
  const edges = useScrollEdges(listRef);
  // A seeded `theme` query is a deep link from Settings ▸ Appearance, not
  // an ordinary palette search. Remember that distinction after the store's
  // one-shot seed has been consumed so only that entry point puts Themes
  // ahead of otherwise valid workspace/project/conversation matches.
  const openedForThemesRef = useRef(rawQuery === "theme");
  const searchRequestRef = useRef(0);
  // Results and completion belong to the same request and publish together.
  // Keying the snapshot also hides old hits during the new query's render,
  // before its effect has had a chance to cancel the previous request.
  const [conversationResult, setConversationResult] = useState<{
    key: { needle: string; workspaceIdsKey: string; eligible: boolean };
    rows: AgentChatSearchResult[];
  } | null>(null);

  // Narrow subscriptions, not the whole snapshot. The palette mounts on the
  // switch path (it is one of the ways to switch), and `appState` itself
  // gets a fresh reference on every snapshot AND delta commit — subscribing
  // to it re-ran the row build on every backend tick while open. These three
  // are the only fields it reads; with structural sharing on the snapshot
  // path and targeted replacement on the delta path they keep their identity
  // unless their own domain moved.
  const workspacesSlice = useAppStore((s) => s.appState?.workspaces);
  const activeWorkspaceId = useAppStore((s) => selectActiveWorkspaceId(s));
  const paneStatuses = useAppStore((s) => s.appState?.pane_statuses);
  const homeDir = useHomeDir();
  const hosts = useHosts();
  const { getKeysForAction } = useResolvedKeybinds();
  const now = useCoarseClock(true);

  const openThemeStudio = useUIStore((s) => s.openThemeStudio);
  const { theme: appliedTheme, omarchy } = useAppTheme();
  const customThemePayloads = useSyncedSettingsStore(
    (s) => s.settings?.appearance?.custom_themes ?? EMPTY_THEME_PAYLOADS,
  );
  const updateSyncedSettings = useSyncedSettingsStore((s) => s.updateSettings);

  const inboxLoaded = useSidebarInboxStore((s) => s.loaded);
  const settled = useSidebarInboxStore((s) => s.settled);
  const snoozed = useSidebarInboxStore((s) => s.snoozed);
  const loadInbox = useSidebarInboxStore((s) => s.load);
  const setProjectFilter = useSidebarInboxStore((s) => s.setFilter);
  const statusSince = useSidebarDensityStore((s) => s.statusSince);
  const settledAt = useSidebarDensityStore((s) => s.settledAt);

  // The shelves decide ordering and the project counts, so the palette can't
  // wait for the sidebar to be the thing that hydrates them. `load` is
  // memoized store-side, so this is a no-op once the inbox has read its blob.
  useEffect(() => {
    void loadInbox();
  }, [loadInbox]);

  const workspaces = useMemo(() => workspacesSlice ?? [], [workspacesSlice]);
  const projectGroups = useProjectGroupedWorkspaces(workspaces, homeDir, hosts);

  const parkedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of settled) ids.add(entry.id);
    for (const entry of snoozed) ids.add(entry.id);
    return ids;
  }, [settled, snoozed]);

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.workspace_id === activeWorkspaceId) ?? null,
    [workspaces, activeWorkspaceId],
  );
  const activePaneId = activeWorkspace?.surfaces.find(
    (s) => s.surface_id === activeWorkspace.active_surface_id,
  )?.active_pane_id;

  // ── Workspace rows ─────────────────────────────────────────────────────
  const workspaceRows = useMemo<WorkspaceRow[]>(() => {
    const repoOf = new Map<string, { name: string; path: string }>();
    for (const group of projectGroups) {
      for (const ws of group.workspaces) {
        repoOf.set(ws.workspace_id, { name: group.projectName, path: group.projectPath });
      }
    }
    const rows = workspaces.map((ws) => {
      const id = ws.workspace_id;
      const status = paneStatuses ? getWorkspaceStatus(ws.surfaces, paneStatuses) : null;
      const repo = repoOf.get(id);
      // Prefer the moment this workspace entered its current state, then the
      // sidebar's settle stamp, then the backend's activity stamp — the same
      // ladder the inbox card's age label walks.
      const activityAt =
        statusSince[id]?.at ?? settledAt[id] ?? ws.last_active_at ?? undefined;
      return {
        kind: "workspace" as const,
        key: `ws:${id}`,
        workspace: ws,
        projectName: repo?.name ?? ws.title,
        projectPath: repo?.path ?? ws.project_root ?? ws.cwd,
        status,
        parked: parkedIds.has(id),
        activityAt,
      };
    });
    return rows.sort(compareWorkspaceOrder);
    // `now` is deliberately absent: the coarse clock returns a fresh value on
    // every render, so depending on it here would re-map and re-sort every
    // workspace on every keystroke. Nothing above is time-derived — the idle
    // age is formatted at render time by the row itself.
  }, [workspaces, projectGroups, paneStatuses, statusSince, settledAt, parkedIds]);

  // ── Project rows ───────────────────────────────────────────────────────
  const projectRows = useMemo<ProjectRow[]>(
    () =>
      projectGroups.map((group) => ({
        kind: "project" as const,
        key: `proj:${group.projectPath}`,
        group,
        activeCount: group.workspaces.filter((w) => !parkedIds.has(w.workspace_id)).length,
      })),
    [projectGroups, parkedIds],
  );

  // ── Command rows ───────────────────────────────────────────────────────
  const canImportChats = useCanImportLocalSessions();
  // Plugin commands: an empty area (no plugin enabled) is the frozen empty
  // array, so this memo yields [] and the palette is unchanged.
  const pluginContributions = useContributions(PALETTE_AREA);
  const pluginCommands = useMemo<PaletteCommand[]>(
    () =>
      pluginContributions.flatMap((c) => {
        const data = c.data as PaletteCommandData | undefined;
        if (!data || typeof data.label !== "string" || typeof data.run !== "function") return [];
        return [{
          id: `plugin:${c.id}`,
          label: data.label,
          icon: data.icon ?? Puzzle,
          keywords: [data.keywords, pluginLabel(pluginIdOf(c.id))].filter(Boolean).join(" "),
          requiresWorkspace: data.requiresWorkspace,
          plugin: true,
          run: (ctx: CommandContext) => {
            try {
              data.run({ workspaceId: ctx.workspace?.workspace_id ?? null });
            } catch (error) {
              reportPluginError(pluginLabel(pluginIdOf(c.id)), "command failed", error);
            }
          },
        }];
      }),
    [pluginContributions],
  );
  const activeStatus = useMemo(
    () =>
      activeWorkspace && paneStatuses
        ? getWorkspaceStatus(activeWorkspace.surfaces, paneStatuses)
        : null,
    [activeWorkspace, paneStatuses],
  );
  const commandContext = useMemo<CommandContext>(
    () => ({
      mobile,
      inboxLoaded,
      workspace: activeWorkspace,
      activePaneId,
      workspaceStatus: activeStatus,
      parked: activeWorkspaceId !== null && parkedIds.has(activeWorkspaceId),
      runningAgent: activeWorkspace
        ? findRunningAgent(activeWorkspace, paneStatuses, activePaneId)
        : null,
      nextWorkspaceId:
        workspaceRows.find((r) => !r.parked && r.workspace.workspace_id !== activeWorkspaceId)
          ?.workspace.workspace_id ?? null,
    }),
    [mobile, inboxLoaded, activeWorkspace, activePaneId, activeStatus, activeWorkspaceId, parkedIds, paneStatuses, workspaceRows],
  );
  const commandRows = useMemo<CommandRow[]>(
    () =>
      [...PALETTE_COMMANDS, ...pluginCommands]
        .filter((c) => !c.requiresWorkspace || (showWorkspaceCommands && activeWorkspace !== null))
        .filter((c) => !mobile || !DESKTOP_CHROME_COMMANDS.has(c.id))
        .filter((c) => !c.requiresChatImport || (!mobile && canImportChats))
        .filter((c) => !c.available || c.available(commandContext))
        .map((command) => ({
          kind: "command" as const,
          key: `cmd:${command.id}`,
          command,
          keys: command.actionId ? getKeysForAction(command.actionId) : "",
        })),
    [activeWorkspace, getKeysForAction, pluginCommands, commandContext, canImportChats, mobile, showWorkspaceCommands],
  );

  // Per-viewer convenience: what this person ran lately, offered first in the
  // resting list. Losing it (private window, cleared storage) costs nothing.
  const [recentCommandIds, setRecentCommandIds] = useState(readRecentCommands);
  const recentRows = useMemo<CommandRow[]>(() => {
    const byId = new Map(commandRows.map((row) => [row.command.id, row]));
    return recentCommandIds.flatMap((id) => {
      const row = byId.get(id);
      return row ? [{ ...row, key: `recent:${id}` }] : [];
    });
  }, [commandRows, recentCommandIds]);

  // ── Theme rows ─────────────────────────────────────────────────────────
  const pluginThemes = usePluginThemes();
  const customThemes = useMemo(
    () => withPluginThemes(parseCustomThemes(customThemePayloads), pluginThemes),
    [customThemePayloads, pluginThemes],
  );
  const allThemes = useMemo(
    () => [...(omarchy ? [omarchy] : []), ...BUILT_IN_THEMES, ...customThemes],
    [customThemes, omarchy],
  );
  const themeRows = useMemo<ThemeRow[]>(
    () =>
      allThemes.map((theme) => ({
        kind: "theme" as const,
        key: themeRowValue(theme.id),
        theme,
      })),
    [allThemes],
  );

  const themeStudioRows = useMemo<ThemeStudioRow[]>(
    () => [
      {
        kind: "theme-studio" as const,
        key: "theme-studio:generate",
        label: "Make a theme from two colors…",
        icon: Plus,
        open: () => openThemeStudio({ mode: "generate" }),
      },
      {
        kind: "theme-studio" as const,
        key: "theme-studio:import",
        label: "Paste a VS Code or shadcn theme…",
        icon: ClipboardPaste,
        open: () => openThemeStudio({ mode: "import" }),
      },
    ],
    [openThemeStudio],
  );

  // ── Filter + rank ──────────────────────────────────────────────────────
  const commandsOnly = query.mode === "commands";
  // `pr ` is its own mode: it ranks pull requests and nothing else, the
  // same way `>` ranks commands and nothing else.
  const prsOnly = query.mode === "prs";

  const matchedPrs = useMemo<PrPaletteRow[]>(
    () =>
      prsOnly
        ? rankPalettePrs(prOverviewRows, query.needle)
            .slice(0, 20)
            .map((row) => ({ kind: "pr" as const, key: `pr:${rowKey(row)}`, row }))
        : [],
    [prsOnly, prOverviewRows, query.needle],
  );

  const matchedWorkspaces = useMemo(
    () =>
      commandsOnly || prsOnly
        ? []
        : query.needle === ""
          ? demoteCurrentWorkspace(
              workspaceRows,
              activeWorkspaceId && `ws:${activeWorkspaceId}`,
              WORKSPACE_CAP_RESTING,
            )
          : rankByQuery(
              workspaceRows,
              query,
              (r) => workspaceSearchText(r.workspace),
              (r) => workspacePathText(r.workspace),
            ),
    [workspaceRows, query, commandsOnly, prsOnly, activeWorkspaceId],
  );
  const matchedProjects = useMemo(
    () =>
      commandsOnly || prsOnly
        ? []
        : rankByQuery(
            projectRows,
            query,
            (r) => r.group.projectName,
            (r) => r.group.projectPath,
          ),
    [projectRows, query, commandsOnly, prsOnly],
  );
  const matchedCommands = useMemo(
    () =>
      // A path query is asking "where", and no command has a location — so
      // outside explicit command mode, path mode drops them rather than
      // letting a long `a/b/c` subsequence-match some unrelated label.
      prsOnly || (query.pathMode && !commandsOnly)
        ? []
        : rankByQuery(
            commandRows,
            query,
            (r) => commandSearchText(r.command),
            (r) => commandSearchText(r.command),
          ),
    [commandRows, query, commandsOnly, prsOnly],
  );

  // Settings pages are search-only: "settings" lists them all, and a query
  // that names a page or one of its rows ("scrollback") jumps straight there.
  const enableAgentChat = useFeatureFlags((s) => s.enableAgentChat);
  const signedIn = useAuthStore((s) => s.user !== null);
  const settingsRows = useMemo<CommandRow[]>(() => {
    if (prsOnly || query.pathMode) return [];
    const pages = settingsSectionsFor(enableAgentChat);
    return settingsPagesForQuery(query.needle, enableAgentChat, signedIn).flatMap((id) => {
      const page = pages.find((item) => item.id === id);
      if (!page) return [];
      return [{
        kind: "command" as const,
        key: `cmd:settings:${id}`,
        command: {
          id: `settings:${id}`,
          label: `Settings · ${page.label}`,
          icon: page.icon,
          run: () => useUIStore.getState().setShowSettings(true, id),
        },
        keys: "",
      }];
    });
  }, [prsOnly, query.pathMode, query.needle, enableAgentChat, signedIn]);

  const searching = query.needle !== "";
  const conversationsEligible =
    searching && !commandsOnly && !prsOnly && !query.pathMode;

  // The search only cares about *which* workspaces are open, but `workspaces`
  // gets a fresh identity on every app-state emit (pane status, streaming, …).
  // Depending on this key instead keeps background churn from clearing the
  // results and restarting the debounce under the user's cursor.
  const workspaceIdsKey = useMemo(
    () => workspaces.map((workspace) => workspace.workspace_id).join("\n"),
    [workspaces],
  );

  const conversationSearchPending = conversationsEligible && workspaceIdsKey !== "";
  // Identity belongs to this visit, not just its text: A → B → A must wait
  // for a fresh A completion rather than reusing A's old hits/empty state.
  const conversationKey = useMemo(
    () => ({ needle: query.needle, workspaceIdsKey, eligible: conversationSearchPending }),
    [query.needle, workspaceIdsKey, conversationSearchPending],
  );
  const conversationCurrent = conversationResult?.key === conversationKey;
  const conversationRows = conversationSearchPending && conversationCurrent
    ? conversationResult.rows : [];
  const conversationSearching = conversationSearchPending && !conversationCurrent;

  // SQLite FTS5 is debounced, but there is only one completion commit: no
  // half-published rows/loading pair, and no stale result after close/re-query.
  useEffect(() => {
    const request = ++searchRequestRef.current;
    if (!conversationSearchPending) {
      setConversationResult(null);
      return;
    }
    const workspaceIds = workspaceIdsKey.split("\n");
    const publish = (rows: AgentChatSearchResult[]) => {
      if (searchRequestRef.current === request) {
        setConversationResult({ key: conversationKey, rows });
      }
    };
    const timer = window.setTimeout(() => {
      void agentChatSearch(query.needle, workspaceIds, 12)
        .then(publish)
        .catch((error) => {
          if (searchRequestRef.current !== request) return;
          console.warn("[command-palette] conversation search failed", error);
          publish([]);
        });
    }, 140);
    return () => {
      window.clearTimeout(timer);
      ++searchRequestRef.current;
    };
  }, [conversationSearchPending, conversationKey, query.needle, workspaceIdsKey]);

  // Themes are search-only. The resting palette answers "where was I?", and
  // six colour rows there would both bury that answer and put a live preview
  // one arrow key away from someone who only meant to switch workspaces.
  // A path query is asking "where", and a palette has no location.
  const themesEligible = searching && !commandsOnly && !query.pathMode;
  // The scheme is part of a theme's name for search purposes: "light" is how
  // you ask for the one light theme in a list that is otherwise all dark, and
  // the row says the same word back.
  const matchedThemes = useMemo(
    () =>
      themesEligible
        ? rankThemeGroup(themeRows, query, (r) =>
            `${r.theme.id === OMARCHY_THEME_ID ? "Follow " : ""}${r.theme.label} ${r.theme.scheme}`)
        : [],
    [themeRows, query, themesEligible],
  );
  const matchedThemeStudio = useMemo(
    () =>
      themesEligible ? rankThemeGroup(themeStudioRows, query, (r) => r.label) : [],
    [themeStudioRows, query, themesEligible],
  );

  // Publish the shelves only after their first read, rather than painting
  // an incorrect active order and moving those rows under the user's cursor.
  const inboxSearching = !inboxLoaded && query.mode === "all";
  const shownWorkspaces = inboxLoaded ? matchedWorkspaces.slice(
    0,
    searching ? WORKSPACE_CAP_SEARCH : WORKSPACE_CAP_RESTING,
  ) : [];
  const shownProjects = inboxLoaded ? matchedProjects.slice(
    0,
    searching ? PROJECT_CAP_SEARCH : PROJECT_CAP_RESTING,
  ) : [];
  const themeResultsFirst =
    openedForThemesRef.current &&
    rawQuery === "theme" &&
    matchedThemes.length + matchedThemeStudio.length > 0;
  // Workspace and plugin commands rank with the core ones but render in their
  // own "This workspace" and "Plugins" groups, so each header counts only its
  // own rows.
  const matchedWorkspaceCommands = useMemo(
    () => matchedCommands.filter((row) => row.command.workspaceScoped),
    [matchedCommands],
  );
  const matchedCoreCommands = useMemo(
    () =>
      matchedCommands.filter(
        (row) => !row.command.plugin && !row.command.workspaceScoped,
      ),
    [matchedCommands],
  );
  const matchedPluginCommands = useMemo(
    () => matchedCommands.filter((row) => row.command.plugin),
    [matchedCommands],
  );
  // Only while nothing has been typed: once there is a query, the ranked
  // groups below already answer it.
  const shownRecent = query.needle === "" && !prsOnly ? recentRows : [];
  const nothingBeforeProjects =
    !themeResultsFirst && shownWorkspaces.length === 0 && shownRecent.length === 0;
  const nothingBeforeCommands =
    shownWorkspaces.length === 0 &&
    shownRecent.length === 0 &&
    shownProjects.length === 0 &&
    conversationRows.length === 0 &&
    matchedThemes.length + matchedThemeStudio.length === 0;
  // Workspaces lead the results, except when the query names a command or a
  // settings page by a word prefix ("sett" → Settings) and no workspace
  // matches that way — then the workspace hits are only subsequence noise, and
  // the command groups move up rather than sinking below them.
  const commandsFirst =
    searching &&
    !commandsOnly &&
    !query.pathMode &&
    [...matchedCommands, ...settingsRows].some((row) =>
      hasWordPrefix(row.command.label, query.needle),
    ) &&
    !shownWorkspaces.some((row) =>
      hasWordPrefix(workspaceSearchText(row.workspace), query.needle),
    );
  const commandsLead = commandsFirst ? !themeResultsFirst : nothingBeforeCommands;
  const prEmpty = prsOnly
    ? prModeEmptyState({
        needle: query.needle,
        rowCount: prOverviewRows.length,
        isLoading: prOverview.isLoading,
        allRootsFailed: prOverview.allRootsFailed,
        rateLimitedUntil: prOverview.rateLimitedUntil,
      })
    : null;

  // Every keystroke re-ranks the list and cmdk re-selects the first row, but
  // it only scrolls on arrow navigation. Resetting here keeps ordinary search
  // results (and the seeded Themes-first ordering) aligned with that row.
  // cmdk can still scroll a seeded selection while the groups are moving
  // (Change theme… lands on the current theme), so the next frame brings the
  // selected row back into view from the top.
  useEffect(() => {
    const list = listRef.current;
    list?.scrollTo({ top: 0 });
    const frame = requestAnimationFrame(() => {
      list?.scrollTo({ top: 0 });
      list
        ?.querySelector<HTMLElement>('[cmdk-item][aria-selected="true"]')
        ?.scrollIntoView?.({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [rawQuery]);
  const totalShown =
    matchedPrs.length +
    shownWorkspaces.length +
    shownProjects.length +
    conversationRows.length +
    matchedThemes.length +
    matchedThemeStudio.length +
    shownRecent.length +
    matchedCommands.length +
    settingsRows.length;

  // ── Live preview ───────────────────────────────────────────────────────
  //
  // The picker's whole argument: the choice is made by looking at the app you
  // were already working in, so highlighting a row repaints the shell, the
  // diff tints, the editor and the terminal ANSI at once. `applyTheme` writes
  // the same runtime variables the applied theme uses — the only difference is
  // `persist: false`, which keeps the boot shadow pointing at the real choice
  // so a crash mid-preview still reopens on the applied theme.
  const [selectedValue, setSelectedValue] = useState("");
  const selectionIntentRef = useRef(false);
  const inboxWasLoadedRef = useRef(inboxLoaded);
  useLayoutEffect(() => {
    const shelvesArrived = inboxLoaded && !inboxWasLoadedRef.current;
    inboxWasLoadedRef.current = inboxLoaded;
    if (shelvesArrived && !selectionIntentRef.current) {
      // cmdk retains its automatic command selection when shelves appear.
      // Move only that untouched default to the first now-visible result;
      // never steal a choice made through keyboard navigation or hovering.
      const first = listRef.current?.querySelector<HTMLElement>('[cmdk-item]:not([aria-disabled="true"])');
      if (first?.dataset.value) setSelectedValue(first.dataset.value);
    }
  }, [inboxLoaded]);
  const previewTheme = useMemo(() => {
    const id = previewedThemeId(selectedValue);
    return id === null ? null : allThemes.find((theme) => theme.id === id) ?? null;
  }, [selectedValue, allThemes]);

  const previewingRef = useRef(false);
  const committedRef = useRef(false);
  // Read by the unmount cleanup, which must not close over a stale value.
  const appliedThemeRef = useRef(appliedTheme);
  appliedThemeRef.current = appliedTheme;

  useEffect(() => {
    if (previewTheme) {
      previewingRef.current = true;
      applyTheme(previewTheme, { persist: false });
    } else if (previewingRef.current) {
      previewingRef.current = false;
      applyTheme(appliedTheme, { persist: false });
    }
  }, [previewTheme, appliedTheme]);

  // Esc, a click outside, or any other close: put back what the user had.
  // Radix unmounts the body on close, so this is the single revert path — and
  // it fires whether or not the palette was showing themes at the time.
  useEffect(
    () => () => {
      if (previewingRef.current && !committedRef.current) {
        applyTheme(appliedThemeRef.current, { persist: false });
      }
    },
    [],
  );

  // ── Actions ────────────────────────────────────────────────────────────
  const close = () => onOpenChange(false);

  const openWorkspace = (workspaceId: string) => {
    close();
    // The one activation path:
    // commits the selection optimistically in this click's own task, clears any
    // active chat draft so a draft surface can't keep holding the view, and
    // traces the switch. Both palette entry points — a workspace row and a
    // project row's top-ranked workspace — land here, so neither can regress to
    // a raw activate that waits on the snapshot round trip.
    activateWorkspaceInteraction(workspaceId).catch(console.error);
  };

  const openProject = (row: ProjectRow) => {
    close();
    // "Go to this project": scope the sidebar inbox to it, then land on its
    // top-ranked workspace — whatever is asking for you there, falling back to
    // the most recently active. The palette's answer to "take me back to what
    // I was doing over there".
    setProjectFilter(row.group.projectPath);
    const target = workspaceRows.find((r) => r.projectPath === row.group.projectPath);
    if (target) openWorkspace(target.workspace.workspace_id);
  };

  const openConversation = (row: AgentChatSearchResult) => {
    close();
    void openConversationSearchResult(row).catch(() => {
      // The navigation helper already surfaces a user-facing toast.
    });
  };

  const runCommand = (command: PaletteCommand) => {
    const recent = pushRecentCommand(recentCommandIds, command.id);
    setRecentCommandIds(recent);
    writeRecentCommands(recent);
    if (command.query !== undefined) {
      // A door into the palette's own theme list: behave exactly like the
      // Settings ▸ Appearance entry, which seeds the same query.
      openedForThemesRef.current = command.query === "theme";
      selectionIntentRef.current = false;
      setRawQuery(command.query);
      return;
    }
    close();
    if (command.run) {
      command.run(commandContext);
      return;
    }
    if (command.actionId) dispatch(command.actionId);
  };

  /** Enter on a theme row: keep what is already on screen. The theme is
   *  already applied as a preview, so this only promotes it — persisting the
   *  boot shadow and writing the synced `appearance.theme` field. */
  const keepTheme = (theme: ThemeDefinition) => {
    committedRef.current = true;
    applyTheme(theme);
    if (theme.id === OMARCHY_THEME_ID) {
      setThemeSource("omarchy");
    } else {
      // The full-settings write persists offline too, matching Theme Studio.
      const settings = useSyncedSettingsStore.getState().settings;
      updateSyncedSettings({ ...settings, appearance: { ...settings.appearance, theme: theme.id } }).catch(console.error);
      setThemeSource("manual");
    }
    close();
  };

  const openStudio = (row: ThemeStudioRow) => {
    close();
    row.open();
  };

  const hasThemeResults = matchedThemes.length + matchedThemeStudio.length > 0;
  // Omit empty siblings so hydration inserts rows without moving commands.
  // Moving them replays cmdk's registration cleanup in StrictMode.
  const hasOtherResults =
    shownWorkspaces.length + matchedPrs.length + shownRecent.length +
    shownProjects.length + conversationRows.length > 0;

  const themeResults = (
    <Fragment>
      {matchedThemes.length + matchedThemeStudio.length > 0 && (
        <GroupHeader
          label="Themes"
          count={`${matchedThemes.length}`}
          first={
            themeResultsFirst ||
            (!commandsFirst &&
              shownWorkspaces.length === 0 &&
              shownProjects.length === 0 &&
              conversationRows.length === 0)
          }
        />
      )}
      {matchedThemes.map((row) => (
        <ThemeItemRow
          key={row.key}
          row={row}
          applied={row.theme.id === appliedTheme.id}
          onSelect={() => keepTheme(row.theme)}
        />
      ))}
      {matchedThemeStudio.map((row) => (
        <ThemeStudioItemRow key={row.key} row={row} onSelect={() => openStudio(row)} />
      ))}
    </Fragment>
  );

  const commandResults = (
    <Fragment>
      {matchedWorkspaceCommands.length > 0 && (
        <GroupHeader
          label="This workspace"
          count={`${matchedWorkspaceCommands.length}`}
          first={commandsLead}
        />
      )}
      {matchedWorkspaceCommands.map((row) => (
        <CommandItemRow key={row.key} row={row} onSelect={() => runCommand(row.command)} />
      ))}
      {matchedCoreCommands.length > 0 && (
        <GroupHeader
          label="Commands"
          count={`${matchedCoreCommands.length}`}
          first={commandsLead && matchedWorkspaceCommands.length === 0}
        />
      )}
      {matchedCoreCommands.map((row) => (
        <CommandItemRow key={row.key} row={row} onSelect={() => runCommand(row.command)} />
      ))}
      {settingsRows.length > 0 && (
        <GroupHeader
          label="Settings pages"
          count={`${settingsRows.length}`}
          first={commandsLead && matchedWorkspaceCommands.length === 0 && matchedCoreCommands.length === 0}
        />
      )}
      {settingsRows.map((row) => (
        <CommandItemRow key={row.key} row={row} onSelect={() => runCommand(row.command)} />
      ))}
      {matchedPluginCommands.length > 0 && (
        <GroupHeader
          label="Plugins"
          count={`${matchedPluginCommands.length}`}
          first={
            commandsLead &&
            matchedWorkspaceCommands.length === 0 &&
            matchedCoreCommands.length === 0 &&
            settingsRows.length === 0
          }
        />
      )}
      {matchedPluginCommands.map((row) => (
        <CommandItemRow key={row.key} row={row} onSelect={() => runCommand(row.command)} />
      ))}
    </Fragment>
  );

  return (
    <CommandPrimitive
      label="Search workspaces, conversations and commands"
      shouldFilter={false}
      loop
      // Controlled selection: cmdk only reports the highlighted row through
      // `onValueChange` when `value` is supplied, and the highlighted row is
      // what the preview follows. cmdk still drives it — arrow keys, hover,
      // and re-selecting the top row after a re-rank all come back through
      // here; the state below is only where the value is parked.
      value={selectedValue}
      onValueChange={setSelectedValue}
      onKeyDownCapture={(event) => {
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) ||
            (event.ctrlKey && ["n", "p", "j", "k"].includes(event.key))) {
          selectionIntentRef.current = true;
        }
      }}
      onPointerMoveCapture={(event) => {
        if ((event.target as Element).closest("[cmdk-item]")) selectionIntentRef.current = true;
      }}
      className="flex w-full flex-col overflow-hidden bg-popover text-popover-foreground"
    >
      {/* Header */}
      <div className="flex h-12.5 flex-none items-center gap-2.5 px-3.5">
        <Search className="size-4 shrink-0 text-subtle-foreground" />
        {!mobile && commandsOnly && <ModeChip>Commands</ModeChip>}
        {!mobile && prsOnly && <ModeChip>Pull requests</ModeChip>}
        {!mobile && previewTheme && <ModeChip>Themes</ModeChip>}
        <CommandPrimitive.Input
          autoFocus
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          value={prefix ? rawQuery.trimStart().slice(prefix.length) : rawQuery}
          onValueChange={(value) => {
            selectionIntentRef.current = false;
            setRawQuery(prefix + value);
          }}
          placeholder={mobile
            ? commandsOnly ? "Find a command" : prsOnly ? "Find a pull request" : "Search Codemux"
            : `Search workspaces, conversations, commands… (${COMMAND_MODE_PREFIX} for commands)`}
          className="h-8.5 min-w-0 flex-1 bg-transparent text-body-lg text-foreground outline-none placeholder:text-subtle-foreground"
        />
        {mobile ? <button type="button" className="mobile-cancel" onClick={close}>Cancel</button> : <Kbd>esc</Kbd>}
      </div>

      {/* Results */}
      <div className="relative">
        <CommandPrimitive.List
          ref={listRef}
          // Reserve the viewport rather than resizing the dialog/footer for
          // every debounce, empty state, and asynchronously added section.
          className="thin-scrollbar [scrollbar-gutter:stable] h-104 max-h-[max(96px,calc(var(--mobile-height,100dvh)-220px))] scroll-py-9 overflow-x-hidden overflow-y-auto pr-0.5 pb-1.5 pl-1.5"
        >
          {totalShown === 0 && prEmpty && <PrModeEmpty state={prEmpty} needle={query.needle} />}
          {totalShown === 0 && !prEmpty && (
            <PaletteEmpty
              headline={
                inboxSearching ? (
                  "Loading workspaces…"
                ) : conversationSearching ? (
                  <span className="inline-flex items-center gap-2">
                    <Spinner className="size-3.5" />
                    Searching conversations…
                  </span>
                ) : query.needle === "" ? (
                  "Nothing to show yet"
                ) : (
                  <>
                    No matches for <Needle>{query.needle}</Needle>
                  </>
                )
              }
              hint={
                <>
                  Try a branch name, a repo, or{" "}
                  <span className="font-mono text-caption">{COMMAND_MODE_PREFIX}</span> for commands
                </>
              }
            />
          )}

          {/* Groups that change place (themes and commands move to the top
              for some queries) render as keyed siblings of one array, so a
              reorder moves their items instead of remounting them. A remount
              lets cmdk reset the selection, so a highlighted command could be
              swapped for a workspace when the inbox finishes loading. */}
          {[
            themeResultsFirst && hasThemeResults && <Fragment key="themes">{themeResults}</Fragment>,
            commandsFirst && <Fragment key="commands">{commandResults}</Fragment>,
            hasOtherResults && <Fragment key="results">

              {shownWorkspaces.length > 0 && (
                <GroupHeader
                  label="Workspaces"
                  count={groupCountLabel(shownWorkspaces.length, matchedWorkspaces.length)}
                  first={!themeResultsFirst && !commandsFirst}
                />
              )}
              {shownWorkspaces.map((row) => (
                <WorkspaceItem
                  key={row.key}
                  row={row}
                  now={now}
                  current={row.workspace.workspace_id === activeWorkspaceId}
                  onSelect={() => openWorkspace(row.workspace.workspace_id)}
                />
              ))}

              {matchedPrs.length > 0 && (
                <GroupHeader label="Pull requests" count={`${matchedPrs.length}`} first />
              )}
              {matchedPrs.map((row) => (
                <PrPaletteItem
                  key={row.key}
                  row={row.row}
                  onSelect={() => {
                    close();
                    useUIStore.getState().setShowPullRequests(true, {
                      projectRoot: row.row.projectRoot,
                      number: row.row.number,
                    });
                  }}
                />
              ))}

              {shownRecent.length > 0 && (
                <GroupHeader
                  label="Recent"
                  count={`${shownRecent.length}`}
                  first={!themeResultsFirst && shownWorkspaces.length === 0}
                />
              )}
              {shownRecent.map((row) => (
                <CommandItemRow key={row.key} row={row} onSelect={() => runCommand(row.command)} />
              ))}

              {shownProjects.length > 0 && (
                <GroupHeader
                  label="Projects"
                  count={groupCountLabel(shownProjects.length, matchedProjects.length)}
                  first={nothingBeforeProjects && !commandsFirst}
                />
              )}
              {shownProjects.map((row) => (
                <ProjectItem key={row.key} row={row} homeDir={homeDir} onSelect={() => openProject(row)} />
              ))}

              {conversationRows.length > 0 && (
                <GroupHeader
                  label="Conversations"
                  count={`${conversationRows.length}`}
                  first={nothingBeforeProjects && !commandsFirst && shownProjects.length === 0}
                />
              )}
              {conversationRows.map((row) => (
                <ConversationItem
                  key={`conversation:${row.thread_id}:${row.message_id ?? "title"}`}
                  row={row}
                  query={query.needle}
                  workspace={workspaces.find((workspace) => workspace.workspace_id === row.workspace_id)}
                  onSelect={() => openConversation(row)}
                />
              ))}
            </Fragment>,
            !themeResultsFirst && hasThemeResults && <Fragment key="themes">{themeResults}</Fragment>,
            !commandsFirst && <Fragment key="commands">{commandResults}</Fragment>,
          ]}
        </CommandPrimitive.List>
        <ScrollEdgeFade edge="top" visible={edges.top} />
        <ScrollEdgeFade edge="bottom" visible={edges.bottom} />
      </div>

      {/* Footer — while a theme is previewing it explains the preview instead
          of the palette, because that is the only moment Esc does something
          other than close. Narrow screens wrap whole hints onto a second
          row instead of squeezing a label or pushing the count out. */}
      {mobile ? (
        <div role="group" aria-label="Search scope" className="mobile-search-scopes">
          {([
            ["all", "All", ""],
            ["commands", "Commands", COMMAND_MODE_PREFIX],
            ["prs", "Pull requests", PR_MODE_PREFIX],
          ] as const).map(([mode, label, prefix]) => (
            <button
              type="button"
              key={mode}
              aria-pressed={query.mode === mode}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                selectionIntentRef.current = false;
                setRawQuery(prefix + query.needle);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      ) : (
        <div className="flex min-h-9.5 flex-none flex-wrap items-center gap-x-4 gap-y-1 border-t border-line bg-background px-3.5 py-2">
          {previewTheme ? (
            <>
              <KeyHint keys="↑↓" label="preview" />
              <KeyHint keys="↵" label="keep it" />
              <KeyHint keys="esc" label={`back to ${appliedTheme.label}`} />
              <span className="ml-auto text-label text-subtle-foreground">
                {previewTheme.id === OMARCHY_THEME_ID ? "follows this desktop" : "syncs to your account"}
              </span>
            </>
          ) : (
            <>
              <KeyHint keys="↑↓" label="navigate" />
              <KeyHint keys="↵" label="open" />
              <KeyHint keys={COMMAND_MODE_PREFIX} label="commands" />
              <KeyHint keys={PR_MODE_PREFIX.trim()} label="pull requests" />
              <span className="ml-auto text-label tabular-nums text-subtle-foreground">
                {resultCountLabel(totalShown)}
              </span>
            </>
          )}
        </div>
      )}
    </CommandPrimitive>
  );
}

// ── Row primitives ───────────────────────────────────────────────────────

/** The mode the query prefix switched into, in front of the input. */
function ModeChip({ children }: { children: React.ReactNode }) {
  return (
    <span className="flex h-5.5 flex-none items-center rounded-sm bg-line-strong px-2 text-label font-medium text-foreground">
      {children}
    </span>
  );
}

/** A typed query echoed back in an empty state: code-like, so mono. */
function Needle({ children }: { children: React.ReactNode }) {
  return <span className="font-mono text-label text-foreground">{children}</span>;
}

function PaletteEmpty({ headline, hint }: { headline: React.ReactNode; hint: React.ReactNode }) {
  return (
    <div
      role="status"
      className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 px-5 text-center"
    >
      <span className="text-body text-muted-foreground">{headline}</span>
      <span className="text-label text-subtle-foreground">{hint}</span>
    </div>
  );
}

function GroupHeader({
  label,
  count,
  first,
}: {
  label: string;
  count: string;
  first?: boolean;
}) {
  return (
    <div
      data-palette-group={label}
      className={cn(
        "sticky top-0 z-10 flex items-baseline gap-2 bg-popover px-2 pb-1 text-caption text-subtle-foreground",
        first ? "pt-1.5" : "pt-3",
      )}
    >
      <span className="flex-1 font-medium">{label}</span>
      <span className="tabular-nums">{count}</span>
    </div>
  );
}

/** Shared row chrome: the 32px selectable line every group renders. The
 *  highlighted row takes the soft selection fill and its title the heavier
 *  weight (`pal-title`); the inks stay as they are. */
function PaletteItem({
  value,
  onSelect,
  className,
  children,
}: {
  value: string;
  onSelect: () => void;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <CommandPrimitive.Item
      value={value}
      onSelect={onSelect}
      className={cn(
        "group/pal-row flex h-8 cursor-pointer items-center gap-2.25 rounded-sm px-2 text-body-sm outline-none select-none data-selected:bg-sel",
        className,
      )}
    >
      {children}
    </CommandPrimitive.Item>
  );
}

/** A row's title: semibold while the row is highlighted. */
const TITLE_CLASS = "truncate group-data-selected/pal-row:font-semibold";

/** The "press enter" key on the highlighted row. Reserves its slot on every
 *  row (invisible, not hidden) so the status column doesn't jump sideways as
 *  the selection moves. */
function EnterBadge() {
  return (
    <Kbd aria-hidden className="invisible w-3.5 justify-end group-data-selected/pal-row:visible">
      ↵
    </Kbd>
  );
}

/** A bare row icon in quiet ink. */
function RowIcon({ icon: Icon }: { icon: React.ComponentType<{ className?: string }> }) {
  return <Icon className="size-3.5 flex-none text-subtle-foreground" />;
}

/** Project tags need a per-project hook, so each row owns its own component
 *  rather than the parent looping hooks (same pattern as the inbox rail). */
function RowProjectTag({ name, path }: { name: string; path: string }) {
  const appearance = useProjectAppearance(path);
  return <ProjectTag name={name} color={appearance.customColor} />;
}

function WorkspaceItem({
  row,
  now,
  current,
  onSelect,
}: {
  row: WorkspaceRow;
  now: number;
  /** The workspace already on screen, tagged like the applied theme row. */
  current: boolean;
  onSelect: () => void;
}) {
  // Formatted here rather than baked into the row so the coarse clock can't
  // invalidate the whole ranked list on every render.
  const idleFor =
    row.status || row.activityAt === undefined
      ? null
      : formatElapsed(Math.max(0, now - row.activityAt));
  const branch = workspaceRowBranch(row.workspace);
  return (
    <PaletteItem className="palette-project-result" value={row.key} onSelect={onSelect}>
      <RowProjectTag name={row.projectName} path={row.projectPath} />
      <span
        className={cn(
          "min-w-0 shrink",
          TITLE_CLASS,
          row.parked ? "text-subtle-foreground" : "text-foreground",
        )}
      >
        {row.workspace.title}
      </span>
      <span className={cn("palette-path min-w-0 shrink-[10] truncate font-mono text-caption text-subtle-foreground", !branch && "hidden")}>
        {branch || row.projectName}
      </span>
      <span className="flex-1" />
      {current && <span className="flex-none text-caption text-subtle-foreground">Current</span>}
      {row.status ? (
        <StatusIndicator
          status={row.status}
          label={STATUS_LABEL[row.status]}
          showLabel
          size="sm"
          className="flex-none text-label"
        />
      ) : (
        <span className="flex flex-none items-center gap-1.5">
          <StatusIndicator status="idle" showLabel size="sm" className="text-label" />
          {idleFor && (
            <span className="text-caption tabular-nums text-subtle-foreground">{idleFor}</span>
          )}
        </span>
      )}
      <EnterBadge />
    </PaletteItem>
  );
}

function ProjectItem({
  row,
  homeDir,
  onSelect,
}: {
  row: ProjectRow;
  homeDir: string | null;
  onSelect: () => void;
}) {
  return (
    <PaletteItem className="palette-project-result" value={row.key} onSelect={onSelect}>
      <RowProjectTag name={row.group.projectName} path={row.group.projectPath} />
      <span className={cn("min-w-0 shrink text-foreground", TITLE_CLASS)}>
        {row.group.projectName}
      </span>
      <span className="palette-path min-w-0 shrink-[10] truncate font-mono text-caption text-subtle-foreground">
        {shortenPath(row.group.projectPath, homeDir)}
      </span>
      <span className="flex-1" />
      <span className="flex-none text-caption tabular-nums text-subtle-foreground">
        {row.activeCount > 0 ? `${row.activeCount} active` : "Idle"}
      </span>
      <EnterBadge />
    </PaletteItem>
  );
}

function ConversationItem({
  row,
  query,
  workspace,
  onSelect,
}: {
  row: AgentChatSearchResult;
  query: string;
  workspace: WorkspaceSnapshot | undefined;
  onSelect: () => void;
}) {
  const Icon =
    row.role === "user" ? UserRound : row.role === "assistant" ? Bot : MessageSquareText;
  const roleLabel = row.role === "user" ? "You" : row.role === "assistant" ? "Agent" : "Title";
  const branch = workspace?.git_branch ?? null;
  const location = workspace?.title;
  return (
    <PaletteItem
      value={`conversation:${row.thread_id}:${row.message_id ?? "title"}`}
      onSelect={onSelect}
      className="h-12.5"
    >
      <RowIcon icon={Icon} />
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className={cn("min-w-0 shrink text-foreground", TITLE_CLASS)}>
            {row.session_title || "Untitled chat"}
          </span>
          {(location || branch) && (
            <span className="min-w-0 shrink-[10] truncate text-label text-subtle-foreground">
              {location}
              {location && branch && <span aria-hidden> · </span>}
              {branch && <span className="font-mono text-caption">{branch}</span>}
            </span>
          )}
        </span>
        <span className="flex min-w-0 items-baseline gap-1.5 text-label text-subtle-foreground">
          <span className="flex-none font-medium text-muted-foreground">{roleLabel}</span>
          <span className="truncate">
            <HighlightedSearchText text={row.snippet} query={query} />
          </span>
        </span>
      </span>
      <EnterBadge />
    </PaletteItem>
  );
}

function HighlightedSearchText({ text, query }: { text: string; query: string }) {
  const terms = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (terms.length === 0) return text;
  const escaped = [...new Set(terms.map((term) => term.toLocaleLowerCase()))]
    .sort((a, b) => b.length - a.length)
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (escaped.length === 0) return text;
  const matcher = new RegExp(`(${escaped.join("|")})`, "giu");
  return text.split(matcher).map((part, index) =>
    escaped.some((term) => part.toLocaleLowerCase().startsWith(term.replace(/\\/g, ""))) ? (
      <mark
        key={`${index}:${part}`}
        className="bg-transparent font-semibold text-foreground"
      >
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

/**
 * A theme row. Everything on it is evidence rather than decoration: the two
 * discs are the theme's own surface and accent, the four squares are the ANSI
 * hues the terminal and code blocks will pick up, and the badge says whether
 * the app comes back light or dark — the one property of a theme you can't
 * read off a 22px disc.
 */
function ThemeItemRow({
  row,
  applied,
  onSelect,
}: {
  row: ThemeRow;
  applied: boolean;
  onSelect: () => void;
}) {
  return (
    <PaletteItem value={row.key} onSelect={onSelect}>
      <ThemeCoins theme={row.theme} size={20} />
      <span className={cn("min-w-0 flex-1 text-foreground", TITLE_CLASS)}>
        {row.theme.id === OMARCHY_THEME_ID ? "Follow Omarchy" : row.theme.label}
        {row.theme.id === OMARCHY_THEME_ID && (
          <span className="ml-2 text-label font-normal text-subtle-foreground">Automatic · {row.theme.label.replace("Omarchy · ", "")}</span>
        )}
      </span>
      <ThemeSchemeBadge scheme={row.theme.scheme} />
      {applied && (
        <span className="flex-none text-caption text-subtle-foreground">
          Current
        </span>
      )}
      <ThemeAnsiDots theme={row.theme} />
      <EnterBadge />
    </PaletteItem>
  );
}

function ThemeStudioItemRow({
  row,
  onSelect,
}: {
  row: ThemeStudioRow;
  onSelect: () => void;
}) {
  return (
    <PaletteItem value={row.key} onSelect={onSelect}>
      <RowIcon icon={row.icon} />
      <span className={cn("min-w-0 flex-1 text-muted-foreground", TITLE_CLASS)}>
        {row.label}
      </span>
      <EnterBadge />
    </PaletteItem>
  );
}

function CommandItemRow({ row, onSelect }: { row: CommandRow; onSelect: () => void }) {
  return (
    <PaletteItem value={row.key} onSelect={onSelect}>
      <RowIcon icon={row.command.icon} />
      <span className={cn("min-w-0 flex-1 text-foreground", TITLE_CLASS)}>
        {row.command.label}
      </span>
      {row.keys && (
        <Kbd className="group-data-selected/pal-row:hidden">{formatKeyCombo(row.keys)}</Kbd>
      )}
      <EnterBadge />
    </PaletteItem>
  );
}

/** What a pull request's checks are doing, in the status vocabulary. */
const PR_CHECKS_STATUS = {
  failing: { status: "failed", label: "Checks failing" },
  pending: { status: "working", label: "Checks running" },
  passing: { status: "done", label: "Checks passing" },
} as const;

/** A pull request in `pr ` mode: number, title, repository, checks. */
function PrPaletteItem({ row, onSelect }: { row: PrRow; onSelect: () => void }) {
  const checks = row.checks ? PR_CHECKS_STATUS[row.checks as keyof typeof PR_CHECKS_STATUS] : undefined;
  return (
    <PaletteItem className="palette-pr-result" value={`pr:${rowKey(row)}`} onSelect={onSelect}>
      <span className="w-9.5 flex-none font-mono text-caption tabular-nums text-muted-foreground">
        {providerRef(resolveProvider(row.providerKind), row.number)}
      </span>
      <span className={cn("min-w-0 shrink text-foreground", TITLE_CLASS)}>
        {row.title}
      </span>
      {row.repo && (
        <span className="min-w-0 shrink-[10] truncate text-label text-subtle-foreground">
          {row.repo}
        </span>
      )}
      <span className="flex-1" />
      {checks && (
        <StatusIndicator
          status={checks.status}
          label={checks.label}
          showLabel
          size="sm"
          className="flex-none text-label"
        />
      )}
      <EnterBadge />
    </PaletteItem>
  );
}

/** The `pr ` empty state: says whether the list is still loading or could
 *  not be fetched, rather than implying the pull request does not exist. */
function PrModeEmpty({ state, needle }: { state: PrModeEmptyState; needle: string }) {
  const headline =
    state.kind === "loading" ? (
      <span className="inline-flex items-center gap-2">
        <Spinner className="size-3.5" aria-hidden />
        Loading pull requests…
      </span>
    ) : state.kind === "rate-limited" ? (
      "Rate limit reached"
    ) : state.kind === "unreachable" ? (
      "Couldn't reach your pull requests"
    ) : state.kind === "none" ? (
      "No open pull requests"
    ) : (
      <>
        No pull requests match <Needle>{needle}</Needle>
      </>
    );
  const hint =
    state.kind === "rate-limited"
      ? `Refreshing resumes at ${new Date(state.until).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`
      : state.kind === "unreachable"
        ? "Check your connection or sign-in, then open Pull requests to retry"
        : "Search by number, title, repository, or author";
  return <PaletteEmpty headline={headline} hint={hint} />;
}
