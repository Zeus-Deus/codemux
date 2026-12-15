import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { parentTool } from "@/components/mobile/mobile-back";
import { Puzzle } from "lucide-react";
import { isPluginPane } from "./right-panel/pane-registry";
import { useContributions } from "@/contrib/react/use-contributions";
import { ContribBoundary, ContribRender } from "@/contrib/react/boundary";
import { pluginLabel, pluginIdOf } from "@/contrib/attribution";
import { RIGHT_PANEL_AREA } from "@/sdk/areas";
import type { RightPaneData } from "@/sdk/host";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { PLATFORM_CONTRIBUTION_SOURCE, platformPluginLabel } from "@/components/plugins/platform-adapter";
import { Activity, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlignJustify,
  Check,
  ChevronRight,
  Code2,
  Columns2,
  Copy,
  Ellipsis,
  ExternalLink,
  Eye,
  EyeOff,
  ListFilter,
  PanelRight as PanelRightIcon,
  RefreshCw,
  Search,
  Terminal,
  WrapText,
  X,
} from "lucide-react";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useShallow } from "zustand/react/shallow";

import { TasksPanel, TasksPaneActions } from "@/components/chat/TasksPanel";
import { DiffPane } from "@/components/diff/DiffPane";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MENU_ROW } from "@/components/ui/menu-chrome";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { browserUrlCrumb } from "@/components/browser/browser-nav";
import { WorkflowPanel } from "@/components/workflows/workflow-panel";
import { useFeatureFlags } from "@/stores/feature-flags";
import { OrchestrationPanel } from "@/components/workflow/orchestration-panel";
import { useWorkspaceWorkflow } from "@/components/workflow/use-workspace-workflow";
import {
  ChangesPanel,
  type ChangesSectionFilter,
} from "@/components/workspace/changes-panel";
import { FileTreePanel } from "@/components/workspace/file-tree-panel";
import { ReviewPanel } from "@/components/workspace/review-panel";
import { useActiveChatTasks } from "@/hooks/use-active-chat-tasks";
import { useTitlebarOverlay } from "@/hooks/use-gui-chrome";
import { useResolvedKeybinds } from "@/hooks/use-resolved-keybinds";
import { isMarkdownFile, type EditorPaneHandle } from "@/components/editor/EditorPane";
import { copyToClipboard, COPY_FAILED_MESSAGE } from "@/lib/clipboard";
import {
  closeSideChat,
  lastSideChatTurn,
  listSavedSideChats,
  openSavedSideChat,
  type SavedSideChat,
  selectWorkspaceSideChat,
  useSideChatStore,
} from "@/lib/agent-chat/side-chat";
import {
  findSubagentView,
  subagentDeckSummary,
  type SubagentDeckSummary,
} from "@/lib/agent-chat/subagents";
import type { ChatViewItem } from "@/lib/agent-chat/types";
import { isImageExtension, isVideoExtension } from "@/lib/editor-languages";
import {
  maxRightPanelWidth,
  resolveRightPanelWidth,
  RIGHT_PANEL_WIDTH_UI_KEY,
} from "@/lib/right-panel-width";
import { cn } from "@/lib/utils";
import { useAgentChatStore } from "@/stores/agent-chat-store";
import { useAppStore } from "@/stores/app-store";
import { useEditorStore } from "@/stores/editor-store";
import { openRightPanelDoc } from "@/lib/open-right-panel-doc";
import { useDiffStore } from "@/stores/diff-store";
import {
  selectShowHiddenFiles,
  useSyncedSettingsStore,
} from "@/stores/synced-settings-store";
import {
  DEFAULT_RIGHT_PANEL_PANES,
  RIGHT_PANEL_EMPTY,
  useUIStore,
  type RightPanelCorePane,
  type RightPanelTab,
} from "@/stores/ui-store";
import {
  createTab,
  dbSetUiState,
  dockBrowserInRightPanel,
  undockBrowserFromRightPanel,
} from "@/tauri/commands";
import type {
  CheckInfo,
  InlineReviewComment,
  ReviewComment,
  WorkspaceSnapshot,
} from "@/tauri/types";

import {
  BrowserPaneActions,
  RightPanelBrowserPane,
} from "./right-panel/browser-pane";
import { DocPane } from "./right-panel/doc-pane";
import { PaneActionButton } from "./right-panel/pane-actions";
import { PaneBar } from "./right-panel/pane-bar";
import { PanePicker } from "./right-panel/pane-picker";
import {
  CONDITIONAL_PANES,
  PANE_REGISTRY,
  docEditorTabId,
  docPanePath,
  isCorePane,
  paneMeta,
} from "./right-panel/pane-registry";
import { PaneTabStrip, type DeckTab } from "./right-panel/pane-tab-strip";
import { SideChatPane } from "./right-panel/side-chat-pane";
import { SubagentsPane } from "./right-panel/subagents-pane";
import { ThreadSubagentView } from "@/components/chat/SubagentView";
import { openSubagent, readSubagentPaneId } from "@/components/chat/subagent-navigation";
import type { SurfaceAction } from "./right-panel/surface-actions";
import { basename } from "@/lib/path";

interface Props {
  workspace: WorkspaceSnapshot;
  activeTab: RightPanelTab;
}

const EMPTY_MESSAGES: ChatViewItem[] = [];

type ChatStoreState = ReturnType<typeof useAgentChatStore.getState>;

function selectThreadMessages(
  state: ChatStoreState,
  threadId: string | null,
): ChatViewItem[] {
  return threadId
    ? (state.threads[threadId]?.messages ?? EMPTY_MESSAGES)
    : EMPTY_MESSAGES;
}

function makeSubagentSummarySelector(
  threadId: string | null,
  dismissed: readonly string[],
): (state: ChatStoreState) => SubagentDeckSummary {
  const dismissedSet = new Set(dismissed);
  let lastMessages: ChatViewItem[] | null = null;
  let lastSummary: SubagentDeckSummary | null = null;
  return (state) => {
    const messages = selectThreadMessages(state, threadId);
    if (messages !== lastMessages || lastSummary === null) {
      lastMessages = messages;
      lastSummary = subagentDeckSummary(messages, dismissedSet);
    }
    return lastSummary;
  };
}

function ThreadSubagentsPane({ threadId, workspaceId }: { threadId: string | null; workspaceId: string }) {
  const messages = useAgentChatStore((s) => selectThreadMessages(s, threadId));
  return <SubagentsPane threadId={threadId} workspaceId={workspaceId} messages={messages} />;
}

function SubagentDetailPane({
  threadId, subagentId, workspace,
}: {
  threadId: string;
  subagentId: string;
  workspace: WorkspaceSnapshot;
}) {
  const messages = useAgentChatStore((s) => selectThreadMessages(s, threadId));
  const mobile = useMobileLayout();
  return (
    <ThreadSubagentView
      messages={messages}
      subagentId={subagentId}
      workspaceId={workspace.workspace_id}
      cwd={workspace.worktree_path ?? workspace.cwd}
      onOpenChild={(id, inMain = false) => openSubagent(workspace.workspace_id, threadId, id, inMain)}
      onOpenParent={(parentId, childId) => {
        if (mobile) useUIStore.getState().collapseRightPanel(workspace.workspace_id);
        else if (useUIStore.getState().rightPanelMaximized) useUIStore.setState({ rightPanelMaximized: false });
        useUIStore.getState().requestEnterSubagent(threadId, parentId, childId);
      }}
    />
  );
}

type ChecksRollup = "pending" | "success" | "failure" | "none";

function rollupChecks(checks: CheckInfo[]): ChecksRollup {
  if (checks.length === 0) return "none";
  let allDone = true;
  for (const c of checks) {
    const s = (c.conclusion ?? c.status).toLowerCase();
    if (s === "failure" || s === "fail") return "failure";
    if (s !== "success" && s !== "pass") allDone = false;
  }
  return allDone ? "success" : "pending";
}

function ReviewTabBadge({
  workspaceId,
  prNumber,
}: {
  workspaceId: string;
  prNumber: number | null;
}) {
  const checksData =
    useQuery<CheckInfo[]>({
      queryKey: ["pr", "checks", workspaceId, prNumber] as const,
      enabled: false,
    }).data ?? [];
  const reviewsData =
    useQuery<ReviewComment[]>({
      queryKey: ["pr", "reviews", workspaceId, prNumber] as const,
      enabled: false,
    }).data ?? [];
  const inlineData =
    useQuery<InlineReviewComment[]>({
      queryKey: ["pr", "inline", workspaceId, prNumber] as const,
      enabled: false,
    }).data ?? [];

  const commentCount =
    reviewsData.length + inlineData.filter((c) => !c.in_reply_to_id).length;
  const status = rollupChecks(checksData);

  return (
    <>
      {commentCount > 0 && <span className="tabular-nums">{commentCount}</span>}
      {status === "pending" && <StatusSymbol status="working" size="sm" />}
      {status === "success" && <StatusSymbol status="done" size="sm" />}
      {status === "failure" && <StatusSymbol status="failed" size="sm" />}
    </>
  );
}

interface DocViewState {
  raw: boolean;
  wrap: boolean;
  tree: boolean;
}

const DEFAULT_DOC_VIEW: DocViewState = { raw: false, wrap: true, tree: false };

function docFolder(filePath: string, root: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const base = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const inside = base && normalized.startsWith(`${base}/`)
    ? normalized.slice(base.length + 1)
    : normalized;
  const cut = inside.lastIndexOf("/");
  return cut > 0 ? inside.slice(0, cut) : "";
}

const CHANGES_FILTER_LABEL: Record<ChangesSectionFilter, string> = {
  all: "All changes",
  staged: "Staged only",
  unstaged: "Changed only",
  conflicts: "Conflicts only",
};

export const RightPanel = memo(function RightPanel({
  workspace,
  activeTab,
}: Props) {
  const mobile = useMobileLayout();
  const workspaceId = workspace.workspace_id;

  const setRightPanelTab = useUIStore((s) => s.setRightPanelTab);
  const collapseRightPanel = useUIStore((s) => s.collapseRightPanel);
  const addRightPanelPane = useUIStore((s) => s.addRightPanelPane);
  const closeRightPanelPane = useUIStore((s) => s.closeRightPanelPane);
  const reorderRightPanelPanes = useUIStore((s) => s.reorderRightPanelPanes);
  const setShowFileSearch = useUIStore((s) => s.setShowFileSearch);
  const setRightPanelWidth = useUIStore((s) => s.setRightPanelWidth);
  const rightPanelWidth = useUIStore((s) =>
    resolveRightPanelWidth(s.rightPanelWidth, s.rightPanelRowWidth),
  );
  const rightPanelRowWidth = useUIStore((s) => s.rightPanelRowWidth);
  const storedPanes = useUIStore((s) => s.rightPanelPanes[workspaceId]);
  const storedDismissed = useUIStore(
    (s) => s.rightPanelDismissedPanes[workspaceId],
  );
  const showHidden = useSyncedSettingsStore(selectShowHiddenFiles);
  const updateSetting = useSyncedSettingsStore((s) => s.updateSetting);
  const { getKeysForAction } = useResolvedKeybinds();

  // Two independent reasons the tab row may need to start 40px down, and
  // both only exist while the titlebar is a floating overlay:
  //   1. the native window controls island pinned to the top-right corner
  //      (desktop only — the web client renders none), and
  //   2. the overlay's own drag layer, which is skipped on the web client
  //      precisely because it has nothing to drag (see title-bar.tsx).
  // With legacy chrome the in-flow `h-9` bar already pushes this panel
  // down, so any clearance here would be a blank band above the tabs.
  const titlebarOverlay = useTitlebarOverlay();

  const workspaceWorkflow = useWorkspaceWorkflow(workspace);
  const enableAgentChat = useFeatureFlags((state) => state.enableAgentChat);
  const {
    threadId,
    tasks: activeChatTasks,
    updatedAt: tasksUpdatedAt,
  } = useActiveChatTasks(workspace);
  const tasksSnapshot =
    activeChatTasks && activeChatTasks.tasks.length > 0
      ? activeChatTasks
      : null;

  const workflowRun =
    workspaceWorkflow.run != null &&
    workspaceWorkflow.run.status !== "pending_approval"
      ? workspaceWorkflow.run
      : null;
  const workflowThreadId =
    workflowRun != null ? workspaceWorkflow.threadId : null;

  const dismissedSubagentAttention = useUIStore(
    (s) => s.dismissedSubagentAttention,
  );
  const subagentsHistoryOpen = useUIStore((s) => s.subagentsHistoryOpen);
  const setSubagentsHistoryOpen = useUIStore((s) => s.setSubagentsHistoryOpen);
  const subagentSummary = useAgentChatStore(
    useShallow(
      useMemo(
        () =>
          makeSubagentSummarySelector(threadId, dismissedSubagentAttention),
        [threadId, dismissedSubagentAttention],
      ),
    ),
  );

  const openSideChat = useSideChatStore(
    useMemo(() => selectWorkspaceSideChat(workspaceId), [workspaceId]),
  );
  const sideChat = openSideChat?.threadId === threadId ? openSideChat : null;
  const [savedSideChatList, setSavedSideChatList] = useState<{
    threadId: string;
    chats: SavedSideChat[];
  } | null>(null);
  const savedSideChats = savedSideChatList?.threadId === threadId ? savedSideChatList?.chats : undefined;
  const sideId = sideChat?.sideId;
  const sideStatus = lastSideChatTurn(sideChat)?.status;
  useEffect(() => {
    if (!threadId || !enableAgentChat || isRemoteClient() || workspace.host_id) return;
    let cancelled = false;
    listSavedSideChats(threadId)
      .then((chats) => {
        if (!cancelled) setSavedSideChatList({ threadId, chats });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [threadId, enableAgentChat, workspace.host_id, sideId, sideStatus]);

  const openPanes = storedPanes ?? DEFAULT_RIGHT_PANEL_PANES;
  const dismissed = storedDismissed;

  const pluginPaneContributions = useContributions(RIGHT_PANEL_AREA);
  const pluginPanes = useMemo(
    () =>
      (isRemoteClient()
        ? pluginPaneContributions.filter((c) => c.source === PLATFORM_CONTRIBUTION_SOURCE)
        : pluginPaneContributions
      ).map((c) => ({
            pane: `plugin:${c.id}` as `plugin:${string}:${string}`,
            contribution: c,
            title: c.title ?? c.id,
            pluginName:
              c.source === PLATFORM_CONTRIBUTION_SOURCE
                ? platformPluginLabel(pluginIdOf(c.id))
                : pluginLabel(pluginIdOf(c.id)),
            icon: (c.data as RightPaneData | undefined)?.icon ?? Puzzle,
          })),
    [pluginPaneContributions],
  );
  const isAvailable = useCallback(
    (id: RightPanelTab): boolean => {
      if (isPluginPane(id)) return pluginPanes.some(panel => panel.pane === id);
      if (!isCorePane(id)) return id.startsWith("doc:") || readSubagentPaneId(id)?.threadId === threadId;
      switch (id) {
        case "workflows":
          return enableAgentChat && !isRemoteClient() && !workspace.host_id && !workspace.attach_only;
        case "tasks":
          return tasksSnapshot != null;
        case "orchestration":
          return workflowRun != null;
        case "subagents":
          return subagentSummary.groups > 0;
        case "side-chat":
          return sideChat != null || Boolean(savedSideChats?.length);
        default:
          return true;
      }
    },
    [tasksSnapshot, workflowRun, subagentSummary.groups, sideChat, savedSideChats?.length, pluginPanes, enableAgentChat, workspace.host_id, workspace.attach_only, threadId],
  );

  useEffect(() => {
    for (const id of CONDITIONAL_PANES) {
      if (!isAvailable(id)) continue;
      if (openPanes.includes(id)) continue;
      if (dismissed?.includes(id)) continue;
      addRightPanelPane(workspaceId, id);
    }
  }, [isAvailable, openPanes, dismissed, addRightPanelPane, workspaceId]);

  // The phone's tools sheet can explicitly open these lists before an
  // agent has started work. Keep auto-opening tied to real data above.
  const canShow = useCallback(
    (id: RightPanelTab) => (mobile && (id === "tasks" || id === "subagents")) || isAvailable(id),
    [mobile, isAvailable],
  );
  const visiblePanes = useMemo(
    () => openPanes.filter(canShow),
    [openPanes, canShow],
  );
  const activePane: RightPanelTab | null = visiblePanes.includes(activeTab)
    ? activeTab
    : mobile ? null : (visiblePanes[0] ?? null);

  const browserSession = useAppStore(
    (s) =>
      s.appState?.agent_browser_sessions?.find(
        (abs) => abs.workspace_id === workspaceId,
      ) ?? null,
  );
  const browserOpen = visiblePanes.includes("browser");
  const browserDocked = browserSession?.right_panel_docked === true;
  const browserAttachedToPane = browserSession?.pane_id != null;
  const browserSessionName = browserSession?.cli_session_name ?? null;
  const [dockError, setDockError] = useState<string | null>(null);
  const [dockRetry, setDockRetry] = useState(0);
  const heldBrowserRef = useRef<{ wsId: string; held: boolean }>({
    wsId: workspaceId,
    held: false,
  });

  useEffect(() => {
    setDockError(null);
    if (heldBrowserRef.current.wsId !== workspaceId) {
      heldBrowserRef.current = { wsId: workspaceId, held: false };
    }
    if (!browserOpen) {
      heldBrowserRef.current.held = false;
      return;
    }
    if (browserDocked) {
      heldBrowserRef.current.held = true;
      return;
    }
    if (heldBrowserRef.current.held && browserAttachedToPane) {
      heldBrowserRef.current.held = false;
      closeRightPanelPane(workspaceId, "browser");
      return;
    }
    let active = true;
    dockBrowserInRightPanel(workspaceId)
      .then(() => {
        const ui = useUIStore.getState();
        const stillOpen = ui
          .getRightPanelPanes(workspaceId)
          .includes("browser");
        const panelUp = ui.getRightPanelTab(workspaceId) !== null;
        if (stillOpen && panelUp) return;
        undockBrowserFromRightPanel(workspaceId, !stillOpen).catch(
          console.error,
        );
      })
      .catch((error) => {
        if (active) setDockError(String(error));
      });
    return () => { active = false; };
  }, [
    browserOpen,
    browserDocked,
    browserAttachedToPane,
    dockRetry,
    closeRightPanelPane,
    workspaceId,
  ]);

  const [docViews, setDocViews] = useState<Record<string, DocViewState>>({});
  const [changesFilter, setChangesFilter] =
    useState<ChangesSectionFilter>("all");
  const [treeRefreshKey, setTreeRefreshKey] = useState(0);
  const [changesRefreshKey, setChangesRefreshKey] = useState(0);
  const [copiedDoc, setCopiedDoc] = useState(false);
  const copyTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (copyTimer.current != null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  const activeDocPath = activePane ? docPanePath(activePane) : null;
  const activeDocIsMedia =
    activeDocPath != null &&
    (isImageExtension(activeDocPath) || isVideoExtension(activeDocPath));
  const docView = activeDocPath
    ? (docViews[activePane as string] ?? DEFAULT_DOC_VIEW)
    : DEFAULT_DOC_VIEW;
  const patchDocView = useCallback(
    (paneId: string, patch: Partial<DocViewState>) =>
      setDocViews((prev) => ({
        ...prev,
        [paneId]: { ...(prev[paneId] ?? DEFAULT_DOC_VIEW), ...patch },
      })),
    [],
  );
  const showActiveDocSource = useCallback(() => {
    if (activePane) patchDocView(activePane, { raw: true });
  }, [activePane, patchDocView]);

  const [selectedDocPath, setSelectedDocPath] = useState<string | null>(null);

  const openDocPane = useCallback(
    (filePath: string) => {
      openRightPanelDoc(workspaceId, filePath);
      setSelectedDocPath(filePath);
    },
    [workspaceId],
  );

  const diffTabId = `right-panel:${workspaceId}:diff`;
  const diffInitTab = useDiffStore((s) => s.initTab);
  const diffSetFile = useDiffStore((s) => s.setFile);
  const diffSetLayout = useDiffStore((s) => s.setLayout);
  const diffTab = useDiffStore((s) => s.tabs[diffTabId]);
  const [diffWrap, setDiffWrap] = useState(true);
  const [changesFocusPath, setChangesFocusPath] = useState<string | null>(null);

  const handlePromoteDiff = useCallback(() => {
    const current = useDiffStore.getState().tabs[diffTabId];
    if (!current?.filePath) return;
    createTab(workspaceId, "diff")
      .then((tabId) => {
        diffInitTab(tabId, { file: current.filePath!, staged: current.staged });
        if (mobile) collapseRightPanel(workspaceId);
      })
      .catch(console.error);
  }, [diffTabId, diffInitTab, workspaceId, mobile, collapseRightPanel]);

  const selectChangesFile = useCallback(
    (filePath: string, staged: boolean) => {
      if (useDiffStore.getState().getTab(diffTabId)) {
        diffSetFile(diffTabId, filePath, staged);
      } else {
        diffInitTab(diffTabId, { file: filePath, staged });
      }
      if (mobile) setRightPanelTab(workspaceId, "diff");
    },
    [diffTabId, diffInitTab, diffSetFile, mobile, setRightPanelTab, workspaceId],
  );

  const dropPane = useCallback(
    (id: RightPanelTab) => {
      closeRightPanelPane(workspaceId, id);
      const filePath = docPanePath(id);
      if (filePath) useEditorStore.getState().removeTab(docEditorTabId(workspaceId, filePath));
      if (id === "side-chat") {
        const open = selectWorkspaceSideChat(workspaceId)(useSideChatStore.getState());
        if (open?.threadId === threadId) void closeSideChat(open.sideId);
      }
      if (id === "browser") {
        // Explicit user close: tell the backend the browser has no surface
        // again, and that this was deliberate so the agent's next command
        // doesn't immediately re-surface it. The Chromium keeps running —
        // same as closing a browser pane in the main area.
        undockBrowserFromRightPanel(workspaceId, true).catch(console.error);
      }
    },
    [closeRightPanelPane, workspaceId, threadId],
  );

  const requestPaneClose = useCallback(
    (id: RightPanelTab, focusAfterSave?: RightPanelTab | null) => {
      const filePath = docPanePath(id);
      if (filePath) {
        const tabId = docEditorTabId(workspaceId, filePath);
        const editor = useEditorStore.getState();
        if (editor.getTab(tabId)?.pendingSave) {
          void editor.awaitPendingSaves(tabId).then((savedTab) => {
            const current = editor.getTab(tabId);
            if (!savedTab || current !== savedTab) {
              if (current) {
                toast.error(`Kept ${basename(filePath)} open. Check that its latest edits are saved before closing.`);
              }
              return;
            }
            const ui = useUIStore.getState();
            const wasActive = ui.getRightPanelTab(workspaceId) === id;
            dropPane(id);
            if (wasActive && focusAfterSave && ui.getRightPanelPanes(workspaceId).includes(focusAfterSave)) {
              setRightPanelTab(workspaceId, focusAfterSave);
            }
          });
          return false;
        }
      }
      dropPane(id);
      return true;
    },
    [dropPane, workspaceId, setRightPanelTab],
  );

  const handleClose = useCallback(
    (id: RightPanelTab) => {
      if (!requestPaneClose(id) || id !== activePane) return;
      if (mobile) {
        setRightPanelTab(workspaceId, parentTool(id));
        return;
      }
      const index = visiblePanes.indexOf(id);
      const remaining = visiblePanes.filter((pane) => pane !== id);
      setRightPanelTab(
        workspaceId,
        remaining[Math.min(index, remaining.length - 1)] ?? RIGHT_PANEL_EMPTY,
      );
    },
    [requestPaneClose, setRightPanelTab, workspaceId, activePane, visiblePanes, mobile],
  );

  const handleCloseMany = useCallback(
    (ids: RightPanelTab[], focus: RightPanelTab | null) => {
      let closedActivePane = false;
      for (const id of ids) {
        if (requestPaneClose(id, focus) && id === activePane) closedActivePane = true;
      }
      if (!closedActivePane) return;
      const remaining = useUIStore.getState().getRightPanelPanes(workspaceId);
      setRightPanelTab(workspaceId, focus ?? visiblePanes.find((id) => remaining.includes(id)) ?? RIGHT_PANEL_EMPTY);
    },
    [requestPaneClose, setRightPanelTab, workspaceId, activePane, visiblePanes],
  );

  const handleSelect = useCallback(
    (id: RightPanelTab) => setRightPanelTab(workspaceId, id),
    [setRightPanelTab, workspaceId],
  );
  const handleReorder = useCallback(
    (ids: RightPanelTab[]) => reorderRightPanelPanes(workspaceId, ids),
    [reorderRightPanelPanes, workspaceId],
  );

  const handleOpenTerminal = useCallback(() => {
    createTab(workspaceId, "terminal").then(() => {
      if (mobile) collapseRightPanel(workspaceId);
    }).catch(console.error);
  }, [workspaceId, mobile, collapseRightPanel]);

  const handleOpenFile = useCallback(() => {
    setShowFileSearch(true, "right-panel");
  }, [setShowFileSearch]);

  // Legacy chrome only. In GUI chrome the panel's expand control is the
  // titlebar's fixed cluster, and it is a *full* expand — the panel takes
  // the whole content row rather than snapping to the 75% width cap. This
  // width-snap stays for the in-flow `h-9` bar, where there is no titlebar
  // cluster to host the real one.
  //
  // "Expanded" is relative to what the layout currently allows, not to a
  // fixed pixel width: the panel's maximum is a share of the row it sits
  // in, so the toggle's far endpoint moves with the window. Before the row
  // has been measured the toggle still works — it just falls back to the
  // stored width so the first click can't snap the panel to a bogus size.
  const panelMaxWidth =
    rightPanelRowWidth > 0
      ? maxRightPanelWidth(rightPanelRowWidth)
      : rightPanelWidth;
  const expanded = rightPanelWidth >= panelMaxWidth;
  const handleToggleExpand = useCallback(() => {
    const next = expanded ? null : Math.round(panelMaxWidth);
    setRightPanelWidth(next);
    dbSetUiState(RIGHT_PANEL_WIDTH_UI_KEY, next === null ? "" : String(next)).catch(
      console.error,
    );
  }, [expanded, panelMaxWidth, setRightPanelWidth]);

  const handleCollapsePanel = useCallback(() => {
    collapseRightPanel(workspaceId);
  }, [collapseRightPanel, workspaceId]);

  const activeEditor = useRef<EditorPaneHandle>(null);
  const handleCopyDoc = useCallback(async () => {
    const editor = activeEditor.current;
    const text = editor?.readText();
    if (text == null) {
      toast.error(editor?.hasLoadError
        ? "This file can’t be copied as text."
        : "Wait for the file to load before copying.");
      return;
    }
    if (!(await copyToClipboard(text))) {
      toast.error(COPY_FAILED_MESSAGE);
      return;
    }
    setCopiedDoc(true);
    if (copyTimer.current != null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopiedDoc(false), 1500);
  }, []);

  const subagentPane = readSubagentPaneId(activePane);
  const subagentTabs = useMemo(() => visiblePanes.flatMap((id) => {
    const pane = readSubagentPaneId(id);
    return pane ? [{ id, ...pane }] : [];
  }), [visiblePanes]);
  const subagentLabels = useAgentChatStore(useShallow((state) => Object.fromEntries(
    subagentTabs.map(({ id, threadId, subagentId }) => {
      const view = findSubagentView(selectThreadMessages(state, threadId), subagentId);
      return [id, view?.name ?? view?.agentType ?? view?.description ?? "Subagent"];
    }),
  )));

  const tabs: DeckTab[] = visiblePanes.map((id) => {
    if (subagentLabels[id]) return { id, label: subagentLabels[id], testId: "subagent-view-tab" };
    const path = docPanePath(id);
    if (path) return { id, label: basename(path), testId: "doc-tab" };
    if (isPluginPane(id)) {
      const panel = pluginPanes.find((panel) => panel.pane === id)!;
      return {
        id,
        label: panel.title,
        attribution: panel.pluginName,
        testId: "plugin-tab",
      };
    }
    const meta = paneMeta(id as RightPanelCorePane)!;
    const tab: DeckTab = { id, label: meta.label };
    switch (id) {
      case "changes":
        tab.testId = "changes-tab";
        if (workspace.git_changed_files > 0)
          tab.badge = workspace.git_changed_files;
        break;
      case "review":
        tab.testId = "review-tab";
        if (workspace.pr_number != null) {
          tab.badge = (
            <ReviewTabBadge
              workspaceId={workspaceId}
              prNumber={workspace.pr_number}
            />
          );
        }
        break;
      case "tasks": {
        tab.testId = "tasks-tab";
        const done =
          tasksSnapshot?.tasks.filter((t) => t.status === "completed").length ??
          0;
        tab.badge = `${done}/${tasksSnapshot?.tasks.length ?? 0}`;
        break;
      }
      case "subagents":
        tab.testId = "subagents-tab";
        if (subagentSummary.attention > 0) {
          tab.badge = subagentSummary.attention;
          tab.badgeTone = "attention";
        } else if (subagentSummary.running > 0) {
          tab.badge = subagentSummary.running;
        }
        break;
      case "workflows":
        tab.testId = "workflows-tab";
        break;
      case "orchestration":
        tab.testId = "orchestration-tab";
        break;
      case "side-chat":
        tab.testId = "side-chat-tab";
        if (lastSideChatTurn(sideChat)?.status === "streaming") {
          tab.badge = <StatusSymbol status="working" size="sm" labelled={false} />;
        }
        break;
    }
    return tab;
  });

  const surfaces: SurfaceAction[] = [
    {
      id: "terminal",
      label: "Terminal tab",
      description: "Opens a shell as a new workspace tab.",
      icon: Terminal,
      onOpen: handleOpenTerminal,
    },
    ...PANE_REGISTRY.filter(
      (meta) => canShow(meta.id) && (mobile || !visiblePanes.includes(meta.id)),
    ).map((meta) => ({
      id: meta.id,
      label: meta.label,
      description: meta.description,
      icon: meta.icon,
      onOpen: () => setRightPanelTab(workspaceId, meta.id),
    })),
    ...pluginPanes
      .filter((panel) => mobile || !visiblePanes.includes(panel.pane))
      .map((panel) => ({
        id: panel.pane,
        label: panel.title,
        description: panel.pluginName,
        icon: panel.icon as SurfaceAction["icon"],
        onOpen: () => setRightPanelTab(workspaceId, panel.pane),
      })),
  ];

  const diffLayoutUnified = diffTab?.layout === "unified";
  const diffViewMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Diff view options"
          title="Diff view options"
          data-testid="diff-view-menu"
          className="flex size-6.5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground data-[state=open]:bg-sel data-[state=open]:text-foreground"
        >
          <Ellipsis className="size-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[188px]">
        <DropdownMenuItem
          className={MENU_ROW}
          onClick={() =>
            diffSetLayout(diffTabId, diffLayoutUnified ? "split" : "unified")
          }
        >
          {diffLayoutUnified ? <Columns2 /> : <AlignJustify />}
          {diffLayoutUnified ? "Split view" : "Unified view"}
        </DropdownMenuItem>
        {!diffLayoutUnified ? null : (
          <DropdownMenuItem
            className={MENU_ROW}
            onClick={() => setDiffWrap((w) => !w)}
          >
            <WrapText />
            {diffWrap ? "Disable soft wrap" : "Soft wrap"}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const promoteDiffButton = (
    <PaneActionButton
      label="Open in a tab"
      icon={ExternalLink}
      disabled={!diffTab?.filePath}
      onClick={handlePromoteDiff}
    />
  );

  let barTitle: ReactNode = null;
  let actions: ReactNode = null;

  if (activeDocPath) {
    const paneKey = activePane as string;
    const folder = docFolder(activeDocPath, workspace.worktree_path ?? workspace.cwd);
    barTitle = folder ? (
      <span className="truncate text-label text-subtle-foreground" title={activeDocPath}>
        {folder}
      </span>
    ) : null;
    actions = (
      <>
        {isMarkdownFile(activeDocPath) && (
          <PaneActionButton
            label={docView.raw ? "Show rendered" : "Show source"}
            icon={Code2}
            active={docView.raw}
            testId="doc-raw-toggle"
            onClick={() => patchDocView(paneKey, { raw: !docView.raw })}
          />
        )}
        {!activeDocIsMedia && (
          <>
            <PaneActionButton
              label={docView.wrap ? "Disable soft wrap" : "Soft wrap"}
              icon={WrapText}
              active={docView.wrap}
              onClick={() => patchDocView(paneKey, { wrap: !docView.wrap })}
            />
            <PaneActionButton
              label={copiedDoc ? "Copied" : "Copy file"}
              icon={copiedDoc ? Check : Copy}
              onClick={handleCopyDoc}
            />
          </>
        )}
        <PaneActionButton
          label="File explorer"
          icon={PanelRightIcon}
          active={docView.tree}
          testId="doc-tree-toggle"
          onClick={() => patchDocView(paneKey, { tree: !docView.tree })}
        />
      </>
    );
  } else {
    switch (activePane) {
      case "files": {
        const keys = getKeysForAction("fileSearch");
        barTitle = (
          <button
            type="button"
            data-testid="files-search"
            onClick={handleOpenFile}
            className="-ml-2 flex h-7 min-w-0 flex-1 items-center gap-2 rounded-sm px-2 text-left text-body-sm text-subtle-foreground transition-colors duration-100 hover:bg-sel hover:text-muted-foreground"
          >
            <Search className="size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 truncate">Search files</span>
            {keys && (
              <kbd className="shrink-0 font-mono text-caption text-subtle-foreground">
                {keys}
              </kbd>
            )}
          </button>
        );
        actions = (
          <>
            <PaneActionButton
              label={showHidden ? "Hide hidden files" : "Show hidden files"}
              icon={showHidden ? EyeOff : Eye}
              active={showHidden}
              testId="files-hidden-toggle"
              onClick={() =>
                updateSetting("file_tree", "show_hidden_files", !showHidden)
              }
            />
            <PaneActionButton
              label="Refresh"
              icon={RefreshCw}
              testId="files-refresh"
              onClick={() => setTreeRefreshKey((n) => n + 1)}
            />
          </>
        );
        break;
      }
      case "diff":
        actions = (
          <>
            {diffViewMenu}
            {promoteDiffButton}
          </>
        );
        break;
      case "browser": {
        // The mobile pane has room for a full-width editable address bar.
        if (mobile) break;
        const browserUrl = browserSession?.current_url ?? null;
        barTitle = !browserDocked ? null : (
          <>
            <span
              data-testid="browser-pane-url"
              className="min-w-0 truncate font-mono text-label text-muted-foreground"
              title={browserUrl ?? undefined}
            >
              {browserUrl ? browserUrlCrumb(browserUrl) : "about:blank"}
            </span>
            {browserSession?.is_active === true && (
              <span className="flex shrink-0 items-center gap-1 text-caption text-subtle-foreground">
                <Eye className="size-3" aria-hidden />
                Agent session
              </span>
            )}
          </>
        );
        actions = browserSessionName ? (
          <BrowserPaneActions sessionName={browserSessionName} />
        ) : null;
        break;
      }
      case "tasks":
        break;
      case "subagents":
        if (subagentSummary.groups > 0) {
          const { running, finished } = subagentSummary;
          barTitle = (
            <>
              <span className={running > 0 ? "font-semibold text-foreground" : undefined}>
                {running > 0 || mobile ? `${running} running` : "No agents running"}
              </span>
              {finished > 0 && (
                <span className="truncate text-subtle-foreground">
                  {finished} finished{!mobile && " this thread"}
                </span>
              )}
            </>
          );
          actions = (
            <button
              type="button"
              data-testid="subagents-history-toggle"
              aria-pressed={subagentsHistoryOpen}
              onClick={() => setSubagentsHistoryOpen(!subagentsHistoryOpen)}
              className={cn(
                "flex h-6.5 items-center gap-1 rounded-sm px-2 text-label transition-colors duration-100 hover:bg-sel hover:text-foreground",
                subagentsHistoryOpen ? "bg-sel text-foreground" : "text-muted-foreground",
              )}
            >
              History
              <ChevronRight className="size-3" aria-hidden />
            </button>
          );
        }
        break;
      case "side-chat":
        if (sideChat) {
          barTitle = (
            <span className="truncate text-subtle-foreground">
              {sideChat.ended ? "Saved side chat" : "Read-only side chat"}
            </span>
          );
        }
        break;
    }
  }

  const changesActions = (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Filter changes"
            title="Filter changes"
            data-testid="changes-filter"
            className={cn(
              "flex size-6.5 shrink-0 items-center justify-center rounded-sm",
              "transition-colors duration-100 hover:bg-sel hover:text-foreground",
              changesFilter === "all"
                ? "text-muted-foreground"
                : "bg-sel text-foreground",
            )}
          >
            <ListFilter className="size-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {(Object.keys(CHANGES_FILTER_LABEL) as ChangesSectionFilter[]).map(
            (value) => (
              <DropdownMenuItem
                key={value}
                className={cn(MENU_ROW, value === changesFilter && "font-semibold")}
                onClick={() => setChangesFilter(value)}
              >
                {CHANGES_FILTER_LABEL[value]}
                {value === changesFilter && <Check className="ml-auto size-3.5" />}
              </DropdownMenuItem>
            ),
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <PaneActionButton
        label="Refresh"
        icon={RefreshCw}
        testId="changes-refresh"
        onClick={() => setChangesRefreshKey((n) => n + 1)}
      />
    </>
  );

  const compactBar = mobile && (activePane === "files" || activePane === "diff");
  const showPaneBar =
    !compactBar &&
    activePane != null &&
    activePane !== "changes" &&
    (barTitle != null || actions != null);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
      {mobile ? (
        <div className="mobile-panel-header">
          <select
            aria-label="Open tool or file"
            className="mobile-pane-picker"
            value={activePane ?? RIGHT_PANEL_EMPTY}
            onChange={(event) => {
              const selected = tabs.find((tab) => tab.id === event.target.value);
              handleSelect(selected?.id ?? RIGHT_PANEL_EMPTY);
            }}
          >
            <option value={RIGHT_PANEL_EMPTY}>All tools</option>
            {tabs.map((tab) => <option key={tab.id} value={tab.id}>{tab.label}</option>)}
          </select>
          <div className="mobile-panel-actions">
            {compactBar && actions}
            {activePane === "changes" && changesActions}
            <button aria-label="Find a file" title="Find a file" onClick={handleOpenFile}>
              <Search className="size-4" aria-hidden />
            </button>
            {activePane && (
              <button aria-label="Close this view" title="Close this view" onClick={() => handleClose(activePane)}>
                <X className="size-4" aria-hidden />
              </button>
            )}
          </div>
        </div>
      ) : (
        <PaneTabStrip
          inTitlebar={titlebarOverlay}
          tabs={tabs}
          activeTab={activePane}
          onSelect={handleSelect}
          onClose={handleClose}
          onCloseMany={handleCloseMany}
          onReorder={handleReorder}
          surfaces={surfaces}
          onOpenFile={handleOpenFile}
          openFileKeys={getKeysForAction("fileSearch")}
          onToggleExpand={handleToggleExpand}
          expanded={expanded}
          onCollapsePanel={handleCollapsePanel}
        />
      )}

      {showPaneBar && <PaneBar title={barTitle} actions={actions} />}

      <div data-mobile-panel={mobile || undefined} className="min-h-0 flex-1 overflow-hidden">
        {/* On phones, a detail fills the panel. Keep its parent list's
            scroll, expanded folders and commit draft. Suspending the file
            tree would reload its root, but we can pause Changes polling. */}
        {(activePane === "files" || (mobile && activeDocPath)) && (
          <div className="h-full" hidden={activePane !== "files"}>
            <FileTreePanel
              workspace={workspace}
              onOpenFile={openDocPane}
              refreshKey={treeRefreshKey}
              selectedPath={selectedDocPath}
            />
          </div>
        )}
        {(activePane === "changes" || (mobile && activePane === "diff")) && (
          <Activity mode={activePane === "changes" ? "visible" : "hidden"}>
            <ChangesPanel
              workspace={workspace}
              refreshKey={changesRefreshKey}
              sectionFilter={changesFilter}
              onOpenDiff={selectChangesFile}
              returnFocusPath={changesFocusPath}
              headerActions={mobile ? null : changesActions}
              selectedFile={
                diffTab?.filePath
                  ? { path: diffTab.filePath, staged: diffTab.staged }
                  : null
              }
              renderInlineDiff={mobile ? undefined : (onBack) => (
                <DiffPane
                  tabId={diffTabId}
                  workspace={workspace}
                  embedded
                  wrap={diffWrap}
                  onBack={onBack}
                  hidePath
                  headerActions={
                    <>
                      {promoteDiffButton}
                      {diffViewMenu}
                    </>
                  }
                />
              )}
            />
          </Activity>
        )}
        {activePane === "files" || activePane === "changes" ? null : activeDocPath ? (
          <DocPane
            ref={activeEditor}
            workspace={workspace}
            filePath={activeDocPath}
            raw={docView.raw}
            wrap={docView.wrap}
            treeOpen={docView.tree}
            onOpenFile={openDocPane}
            onSearchFiles={handleOpenFile}
            onRequestRawView={showActiveDocSource}
            treeRefreshKey={treeRefreshKey}
          />
        ) : activePane && isPluginPane(activePane) ? (
          (() => {
            const panel = pluginPanes.find((p) => p.pane === activePane);
            return panel?.contribution.render ? (
              <div className="h-full min-h-0 overflow-auto" data-plugin-pane={panel.contribution.id}>
                <ContribBoundary key={panel.contribution.id} id={panel.contribution.id} variant="block">
                  <ContribRender render={panel.contribution.render} props={{ workspaceId }} />
                </ContribBoundary>
              </div>
            ) : null;
          })()
        ) : subagentPane ? (
          <SubagentDetailPane key={activePane} {...subagentPane} workspace={workspace} />
        ) : activePane === "diff" ? (
          <DiffPane
            tabId={diffTabId}
            workspace={workspace}
            embedded
            wrap={diffWrap}
            onBack={() => {
              setChangesFocusPath(diffTab?.filePath ?? null);
              setRightPanelTab(workspaceId, "changes");
            }}
          />
        ) : activePane === "review" ? (
          <ReviewPanel workspace={workspace} />
        ) : activePane === "browser" ? (
          <RightPanelBrowserPane
            session={browserDocked ? browserSession : null}
            workspaceId={workspaceId}
            mobile={mobile}
            error={dockError}
            onRetry={() => setDockRetry((count) => count + 1)}
          />
        ) : activePane === "workflows" ? (
          <WorkflowPanel key={workspaceId} workspaceId={workspaceId} />
        ) : activePane === "tasks" && tasksSnapshot ? (
          <TasksPanel
            snapshot={tasksSnapshot}
            updatedAt={tasksUpdatedAt}
            actions={<TasksPaneActions snapshot={tasksSnapshot} />}
          />
        ) : activePane === "tasks" ? (
          <p className="flex h-full items-center justify-center px-6 text-center text-body-sm text-muted-foreground">
            No tasks in this thread yet.
          </p>
        ) : activePane === "orchestration" && workflowRun ? (
          <OrchestrationPanel
            workspace={workspace}
            run={workflowRun}
            threadId={workflowThreadId}
          />
        ) : activePane === "subagents" ? (
          <ThreadSubagentsPane threadId={threadId} workspaceId={workspaceId} />
        ) : activePane === "side-chat" ? (
          <SideChatPane
            key={sideChat?.sideId ?? "none"}
            chat={sideChat}
            savedChats={savedSideChats}
            onOpenSaved={(saved) => {
              if (threadId) openSavedSideChat(saved, threadId, workspaceId);
            }}
            workspaceId={workspaceId}
            cwd={workspace.cwd}
          />
        ) : (
          <PanePicker surfaces={surfaces} />
        )}
      </div>
    </div>
  );
});
