import { beginRemoteNavigation, isCurrentRemoteNavigation } from "@/remote/navigation";
import type { MessageProvenance } from "./events";
import { containsPane, projectRemotePanes, rememberRemotePane } from "@/remote/pane-selection";
import type { MessageDelivery } from "@/lib/agent-chat/message-delivery";
import { invoke, Channel } from "@tauri-apps/api/core";

import { bytesToBase64 } from "@/lib/agent-chat/attachment-block";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { PartialPresetLaunchError, type PartialPresetLaunchResponse } from "@/lib/partial-preset-launch";
import { useEditorStore } from "@/stores/editor-store";
import {
  noteLocalActivationFallback,
  noteLocalWorkspaceActivation,
} from "@/lib/local-activation";

export { Channel };
import type {
  AgentBrowserSession,
  AgentChatProviderKind,
  AgentChatTurnDiff,
  ChatForkCreated,
  ChatForkDestination,
  ChatForkOrigin,
  ModelSelection,
  ProviderChatCapabilities,
  ProviderHealthReport,
} from "./types";
import type { AgentChatEventPayload, ApprovalDecision } from "./events";
import type {
  UserSettings,
  SettingsPersistence,
  PresetLaunchConfig,
  AppStateSnapshot,
  AuthResponse,
  SessionBootstrap,
  SessionRefresh,
  BaseBranchDiff,
  BranchDetail,
  CheckInfo,
  EditorInfo,
  FileAttachmentInfo,
  FileDiff,
  FileEntry,
  FileMatch,
  FolderAttachmentInfo,
  FolderMatch,
  GitHubIssue,
  GitBranchInfo,
  GitFileStatus,
  CommitSummary,
  PrDescriptionDraft,
  LaunchMode,
  ProviderDiagnostic,
  ProviderAuthStatus,
  ResourceMetricsSnapshot,
  PresetStoreSnapshot,
  PullRequestInfo,
  IncomingPrItem,
  PrOverviewStats,
  PrsOverview,
  GhRateLimit,
  ReviewComment,
  InlineReviewComment,
  PrReviewThread,
  PrTimelineEvent,
  PrDraftComment,
  MergeState,
  SearchResult,
  TabKind,
  TerminalStatusPayload,
  ThemeColors,
  WorkspaceConfig,
  WorktreeInfo,
  ProjectScripts,
  DetectedSetup,
  RunCandidate,
  WebRemoteStatus,
  WebRemoteEndpoint,
  BlockedRelayBrowser,
  WebRemoteSessionView,
  WebRemotePairingInfo,
  WebRemoteBindScope,
  WebRemoteRegistrationStatus,
  NativePerformanceDiagnostics,
} from "./types";

async function invokeAgentConnector<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (isRemoteClient()) throw new Error("Manage connections from the desktop.");
  return args ? invoke<T>(command, args) : invoke<T>(command);
}

export const agentConnectorStatus = () =>
  invokeAgentConnector<import("./types").AgentConnectorStatus>("agent_connector_status");

export const agentConnectorSetConfig = (config: { enabled: boolean; publicOrigin: string | null; port?: number }) =>
  invokeAgentConnector<import("./types").AgentConnectorStatus>("agent_connector_set_config", {
    enabled: config.enabled,
    publicOrigin: config.publicOrigin,
    ...(config.port === undefined ? {} : { port: config.port }),
  });

export const agentConnectorIssue = (request: {
  label: string;
  access: import("./types").AgentConnectorAccess;
  expiresInHours?: number;
}) =>
  invokeAgentConnector<import("./types").AgentConnectorIssuedToken>("agent_connector_issue", {
    label: request.label,
    access: request.access,
    ...(request.expiresInHours === undefined ? {} : { expiresInHours: request.expiresInHours }),
  });

export const agentConnectorRevokeAll = () =>
  invokeAgentConnector<void>("agent_connector_revoke_all");

export const agentConnectorApprove = (requestId: string, access: import("./types").AgentConnectorAccess) =>
  invokeAgentConnector<void>("agent_connector_approve", { requestId, access });

export const agentConnectorDeny = (requestId: string) =>
  invokeAgentConnector<void>("agent_connector_deny", { requestId });

export const agentConnectorRevoke = (clientId: string) =>
  invokeAgentConnector<void>("agent_connector_revoke", { clientId });

export const getPerformanceDiagnostics = () =>
  invoke<NativePerformanceDiagnostics>("get_performance_diagnostics");

export const listProjectFiles = (
  cwd: string,
  query: string | null,
  limit: number,
) =>
  invoke<FileMatch[]>("list_project_files", { cwd, query, limit });

export const readFileForAttachment = (
  absolutePath: string,
  cwd: string | null,
) =>
  invoke<FileAttachmentInfo>("read_file_for_attachment", {
    absolutePath,
    cwd,
  });

export const listProjectFolders = (
  cwd: string,
  query: string | null,
  limit: number,
) =>
  invoke<FolderMatch[]>("list_project_folders", { cwd, query, limit });

/** Read a folder for attachment — depth-bounded walk that produces a
 *  pre-rendered unicode tree. The agent uses the path to explore via
 *  `Read` / `Grep` once attached. */
export const readFolderForAttachment = (
  absolutePath: string,
  cwd: string | null,
  maxDepth: number,
) =>
  invoke<FolderAttachmentInfo>("read_folder_for_attachment", {
    absolutePath,
    cwd,
    maxDepth,
  });

export const startOauthFlow = () =>
  invoke<void>("start_oauth_flow");

export const signinEmail = (email: string, password: string) =>
  invoke<AuthResponse>("signin_email", { email, password });

export const signupEmail = (email: string, password: string, name: string) =>
  invoke<void>("signup_email", { email, password, name });

export const forgotPassword = (email: string) =>
  invoke<void>("forgot_password", { email });

export const resendVerificationEmail = (email: string) =>
  invoke<void>("resend_verification_email", { email });

export const bootstrapSession = () =>
  invoke<SessionBootstrap>("bootstrap_session");

export const refreshSession = () =>
  invoke<SessionRefresh>("refresh_session");

export const signOut = () =>
  invoke<void>("sign_out");

export interface SyncStatus {
  syncAvailable: boolean;
  authMethod: "email" | "github" | null;
}

export const getSyncStatus = () => invoke<SyncStatus>("get_sync_status");

export interface SkillsSyncResult {
  pushedCount: number;
  pulledCount: number;
  conflictCount: number;
  errorCount: number;
}

export type SkillsSyncStateSnapshot =
  | { state: "idle"; lastSyncAtMillis: number | null }
  | { state: "syncing"; startedAtMillis: number }
  | { state: "error"; lastError: string; atMillis: number };

export const skillsSyncNow = () =>
  invoke<SkillsSyncResult>("skills_sync_now");

export const skillsSyncStatus = () =>
  invoke<SkillsSyncStateSnapshot>("skills_sync_status");

export interface ExportSummary {
  path: string;
  skillCount: number;
  bytesWritten: number;
  failedCount: number;
}

export interface ImportSummary {
  queuedCount: number;
  failedCount: number;
  mismatchedEmail: boolean;
}

export const getExportRecommendedFilename = () =>
  invoke<string>("get_export_recommended_filename");

export const exportSkillsToFile = (filePath: string) =>
  invoke<ExportSummary>("export_skills_to_file", { filePath });

export const importSkillsFromFile = (filePath: string) =>
  invoke<ImportSummary>("import_skills_from_file", { filePath });

export const getSyncedSettings = () =>
  invoke<SettingsPersistence>("get_synced_settings");

export const updateSyncedSettings = (settings: UserSettings) =>
  invoke<SettingsPersistence>("update_synced_settings", { settings });

export const updateSetting = (section: string, key: string, value: unknown) =>
  invoke<SettingsPersistence>("update_setting", { section, key, value });

export const resetSyncedSettings = () =>
  invoke<SettingsPersistence>("reset_synced_settings");

export const getResourceMetrics = (detail = true) =>
  invoke<ResourceMetricsSnapshot>("get_resource_metrics", { detail });

export const getAppState = () =>
  invoke<AppStateSnapshot>("get_app_state");

export const activateTerminalSession = async (sessionId: string) => {
  await invoke("activate_terminal_session", { sessionId });
  if (isRemoteClient()) {
    const { getSessionWorkspaceId } = await import("@/stores/app-store");
    const workspaceId = getSessionWorkspaceId(sessionId);
    if (workspaceId) await activateWorkspace(workspaceId);
  }
};

export const restartTerminalSession = (sessionId: string, expectedRestartToken: string) =>
  invoke<boolean | null | void>("restart_terminal_session", { sessionId, expectedRestartToken });

export const createWorkspace = (cwd: string | null = null) =>
  invoke<string>("create_workspace", { cwd });

export interface WorkspaceCreateResult {
  workspaceId: string;
  cwd: string | null;
  adopted: boolean;
  initialTabId?: string | null;
}

function normalizeWorkspaceCreate(raw: unknown): WorkspaceCreateResult {
  if (typeof raw === "string") return { workspaceId: raw, cwd: null, adopted: false, initialTabId: null };
  const obj = (raw ?? {}) as {
    workspace_id?: string;
    workspaceId?: string;
    cwd?: string | null;
    adopted?: boolean;
    initial_tab_id?: string | null;
    initialTabId?: string | null;
  };
  return {
    workspaceId: obj.workspace_id ?? obj.workspaceId ?? "",
    cwd: obj.cwd ?? null,
    adopted: obj.adopted === true,
    initialTabId: obj.initial_tab_id ?? obj.initialTabId ?? null,
  };
}

export interface InitialChatPane {
  provider: AgentChatProviderKind;
  thread_id: string;
}

export const createEmptyWorkspaceResult = (
  cwd: string,
  opts?: { skipSetup?: boolean; initialChat?: InitialChatPane; select?: boolean },
): Promise<WorkspaceCreateResult> =>
  invoke<unknown>(opts?.initialChat ? "materialize_chat_workspace" : "create_empty_workspace", {
    cwd,
    ...(opts?.initialChat ? { initialChat: opts.initialChat } : {}),
    skipSetup: opts?.skipSetup ?? null,
    ...(opts?.select !== undefined ? { select: opts.select } : {}),
  }).then(normalizeWorkspaceCreate);

export const createEmptyWorkspace = (
  cwd: string,
  opts?: { skipSetup?: boolean; initialChat?: InitialChatPane; select?: boolean },
): Promise<string> =>
  createEmptyWorkspaceResult(cwd, opts).then((r) => r.workspaceId);

export const getOrCreateHomeWorkspace = () =>
  invoke<string>("get_or_create_home_workspace");

export const listChatProviderCapabilities = (
  provider: AgentChatProviderKind,
  force?: boolean,
  accountId?: string,
) =>
  invoke<ProviderChatCapabilities>("list_chat_provider_capabilities", {
    provider,
    force,
    accountId,
  });

export const agentChatProviderHealth = (provider: AgentChatProviderKind) =>
  invoke<ProviderHealthReport>("agent_chat_provider_health", { provider });

export const openProviderLoginTerminal = (
  workspaceId: string,
  provider: AgentChatProviderKind,
) => invoke("open_provider_login_terminal", { workspaceId, provider });

/** Opens a terminal tab with `provider`'s install command typed at the
 *  prompt and not run. Claude Code, Codex and OpenCode only. */
export const openProviderInstallTerminal = (
  workspaceId: string,
  provider: AgentChatProviderKind,
) => invoke("open_provider_install_terminal", { workspaceId, provider });

export const listLaunchGeminiModels = () =>
  invoke<Array<{ id: string; label: string }>>("list_launch_gemini_models");

export const reloadInterface = () => invoke<void>("reload_interface");


export const activateWorkspace = async (workspaceId: string) => {
  const sequence = beginRemoteNavigation();
  noteLocalWorkspaceActivation(workspaceId);
  if (!isRemoteClient()) return invoke("activate_workspace", { workspaceId });
  await invoke("touch_workspace", { workspaceId });
  const { useAppStore } = await import("@/stores/app-store");
  if (!useAppStore.getState().appState?.workspaces.some((w) => w.workspace_id === workspaceId)) {
    useAppStore.getState().setAppState(await getAppState());
  }
  if (isCurrentRemoteNavigation(sequence)) {
    useAppStore.getState().setRemoteActiveWorkspace(workspaceId);
    useAppStore.getState().clearPendingActivation(workspaceId);
  }
};

export const renameWorkspace = (workspaceId: string, title: string) =>
  invoke("rename_workspace", { workspaceId, title });

export const setWorkspaceMuted = (workspaceId: string, muted: boolean) =>
  invoke("set_workspace_muted", { workspaceId, muted });

export const setWorkspacePinned = (workspaceId: string, pinned: boolean) =>
  invoke<void>("set_workspace_pinned", { workspaceId, pinned });

export const closeWorkspace = (workspaceId: string, forceDelete: boolean) => {
  noteLocalActivationFallback();
  return invoke<string>("close_workspace", { workspaceId, forceDelete });
};

export const splitPane = (paneId: string, direction: "horizontal" | "vertical") =>
  invoke<string>("split_pane", { paneId, direction });

export const activatePane = async (paneId: string) => {
  const sequence = beginRemoteNavigation();
  if (!isRemoteClient()) return invoke("activate_pane", { paneId });
  const { useAppStore } = await import("@/stores/app-store");
  if (!isCurrentRemoteNavigation(sequence)) return;
  const snapshot = useAppStore.getState().appState;
  for (const workspace of snapshot?.workspaces ?? []) {
    const surface = workspace.surfaces.find(s => containsPane(s.root, paneId));
    const tab = workspace.tabs.find(t => t.surface_id === surface?.surface_id);
    if (tab) { rememberRemotePane(workspace.workspace_id, tab.tab_id, paneId); break; }
  }
  useAppStore.setState(s => s.appState ? { appState: projectRemotePanes(s.appState) } : {});
};

export const cyclePane = (step: number) =>
  invoke<string>("cycle_pane", { step });

export const closePane = (paneId: string) =>
  invoke<string | null>("close_pane", { paneId });

export const agentChatClosePane = (paneId: string) =>
  invoke<void>("agent_chat_close_pane", { paneId });

export const swapPanes = (sourcePaneId: string, targetPaneId: string) =>
  invoke("swap_panes", { sourcePaneId, targetPaneId });

export const resizeSplit = (paneId: string, childSizes: number[]) =>
  invoke("resize_split", { paneId, childSizes });

export const createBrowserPane = (paneId: string, url?: string) =>
  invoke<string>("create_browser_pane", { paneId, url: url ?? null });

export const dockBrowserInRightPanel = (workspaceId: string) =>
  invoke<AgentBrowserSession>("dock_browser_in_right_panel", { workspaceId });

export const undockBrowserFromRightPanel = (
  workspaceId: string,
  dismissed: boolean,
) => invoke("undock_browser_from_right_panel", { workspaceId, dismissed });

export const createTab = async (workspaceId: string, kind: TabKind) => {
  const sequence = beginRemoteNavigation();
  const id = await invoke<string>("create_tab", { workspaceId, kind });
  if (isRemoteClient()) { await refreshRemoteWorkspaceView(workspaceId, id, undefined, sequence); }
  return id;
};

async function refreshRemoteWorkspaceView(workspaceId: string, tabId: string | undefined, paneId: string | undefined, sequence: number) {
  const snapshot = await getAppState();
  const workspace = snapshot.workspaces.find(w => w.workspace_id === workspaceId);
  if (!workspace) return;
  const tab = paneId ? workspace.tabs.find(t => workspace.surfaces.some(s => s.surface_id === t.surface_id && containsPane(s.root, paneId))) : undefined;
  const { useAppStore } = await import("@/stores/app-store");
  if (!isCurrentRemoteNavigation(sequence)) return;
  rememberRemotePane(workspaceId, tabId ?? tab?.tab_id ?? workspace.active_tab_id, paneId);
  useAppStore.getState().setAppState(snapshot);
  useAppStore.setState(s => s.appState ? { appState: projectRemotePanes(s.appState) } : {});
}

export const closeTab = (workspaceId: string, tabId: string) =>
  useEditorStore.getState().closeTab(tabId, () => invoke("close_tab", { workspaceId, tabId }));

export const activateTab = async (workspaceId: string, tabId: string) => {
  const sequence = beginRemoteNavigation();
  if (!isRemoteClient()) return invoke("activate_tab", { workspaceId, tabId });
  const { useAppStore } = await import("@/stores/app-store");
  if (!isCurrentRemoteNavigation(sequence)) return;
  rememberRemotePane(workspaceId, tabId);
  useAppStore.setState(s => s.appState ? { appState: projectRemotePanes(s.appState) } : {});
};

export const renameTab = (workspaceId: string, tabId: string, title: string) =>
  invoke("rename_tab", { workspaceId, tabId, title });

export const reorderTabs = (workspaceId: string, tabIds: string[]) =>
  invoke("reorder_tabs", { workspaceId, tabIds });

export const killPort = (port: number) =>
  invoke("kill_port", { port });

export const detectEditors = () =>
  invoke<EditorInfo[]>("detect_editors");

export const openInEditor = (editorId: string, path: string) =>
  invoke<void>("open_in_editor", { editorId, path });

export const createWorktreeWorkspaceResult = (
  repoPath: string,
  branch: string,
  newBranch: boolean,
  layout: string,
  base?: string | null,
  initialPrompt?: string | null,
  agentPresetId?: string | null,
  prNumber?: number | null,
  modelSelection?: ModelSelection | null,
  initialChat?: InitialChatPane,
  select?: boolean,
): Promise<WorkspaceCreateResult> =>
  invoke<unknown>("create_worktree_workspace", {
    ...(select !== undefined ? { select } : {}),
    ...(initialChat ? { initialChat } : {}),
    repoPath,
    branch,
    newBranch,
    base: base ?? null,
    layout,
    initialPrompt: initialPrompt ?? null,
    agentPresetId: agentPresetId ?? null,
    modelSelection: modelSelection ?? null,
    prNumber: prNumber ?? null,
  }).then(normalizeWorkspaceCreate);

export const createWorktreeWorkspace = (
  repoPath: string,
  branch: string,
  newBranch: boolean,
  layout: string,
  base?: string | null,
  initialPrompt?: string | null,
  agentPresetId?: string | null,
  prNumber?: number | null,
  modelSelection?: ModelSelection | null,
): Promise<string> =>
  createWorktreeWorkspaceResult(
    repoPath,
    branch,
    newBranch,
    layout,
    base,
    initialPrompt,
    agentPresetId,
    prNumber,
    modelSelection,
  ).then((r) => r.workspaceId);

export const generateBranchName = (
  prompt: string,
  projectPath: string,
  utilitySelection: UtilityModelSelection | null,
) =>
  invoke<string>("generate_branch_name", { prompt, projectPath, utilitySelection });

export const generateWorkspaceTitle = (
  prompt: string,
  utilitySelection: UtilityModelSelection | null,
) =>
  invoke<string | null>("generate_workspace_title", { prompt, utilitySelection });

export const generateRandomBranchName = (projectPath: string) =>
  invoke<string>("generate_random_branch_name", { projectPath });

export const importWorktreeWorkspace = (
  worktreePath: string,
  branch: string,
  layout: string,
) =>
  invoke<string>("import_worktree_workspace", { worktreePath, branch, layout });

export const closeWorkspaceWithWorktree = (
  workspaceId: string,
  removeWorktree: boolean,
  deleteBranch: boolean,
  forceDelete: boolean,
) => {
  noteLocalActivationFallback();
  return invoke<void>("close_workspace_with_worktree", { workspaceId, removeWorktree, deleteBranch, forceDelete });
};

export const archiveWorkspace = (workspaceId: string) => {
  noteLocalActivationFallback();
  return invoke<string>("archive_workspace", { workspaceId });
};

export const archiveWorkspaceWithoutTeardown = (workspaceId: string) => {
  if (isRemoteClient()) {
    return Promise.reject(new Error("Archiving without teardown requires the desktop app."));
  }
  noteLocalActivationFallback();
  return invoke<string>("archive_workspace_without_teardown", { workspaceId });
};

export const unarchiveWorkspace = async (
  archiveId: string,
  { select = true }: { select?: boolean } = {},
) => {
  const id = await invoke<string>("unarchive_workspace", { archiveId, select });
  if (select && isRemoteClient()) await activateWorkspace(id);
  return id;
};

/** Permanently drop an archive entry, optionally deleting the worktree
 *  (and branch) from disk. Protected/root entries refuse
 *  `deleteWorktree`; a dirty worktree with `forceDelete=false` rejects
 *  with a message matching /use force/i so the UI can escalate. */
export const deleteArchivedWorkspace = (
  archiveId: string,
  deleteWorktree: boolean,
  deleteBranch: boolean,
  forceDelete: boolean,
) =>
  invoke<void>("delete_archived_workspace", {
    archiveId,
    deleteWorktree,
    deleteBranch,
    forceDelete,
  });

export const getWorkspaceConfig = (path: string) =>
  invoke<WorkspaceConfig | null>("get_workspace_config", { path });

export const hasCodemuxinclude = (path: string) =>
  invoke<boolean>("has_codemuxinclude", { path });

export const runWorkspaceSetup = (workspaceId: string) =>
  invoke<void>("run_workspace_setup", { workspaceId });

export const getProjectScripts = (path: string) =>
  invoke<ProjectScripts | null>("get_project_scripts", { path });

export const getProjectScriptsForReview = (path: string) =>
  invoke<(ProjectScripts & { review_root?: string; review_id?: string }) | null>(
    "get_project_scripts_for_review",
    { path },
  );

export const discardProjectScriptsReview = (reviewId: string) =>
  invoke<void>("discard_project_scripts_review", { reviewId });

export const setProjectScripts = (
  path: string,
  scripts: ProjectScripts,
  reviewId?: string,
  reviewed?: boolean,
) => invoke<void>("set_project_scripts", { path, scripts, reviewId, reviewed });

export const setProjectRunScript = (path: string, run: string) =>
  invoke<void>("set_project_run_script", { path, run });

export const runProjectDevCommand = (workspaceId: string, forceNew?: boolean) =>
  invoke<void>("run_project_dev_command", { workspaceId, forceNew: forceNew ?? false });

export const detectPackageManager = (projectPath: string) =>
  invoke<DetectedSetup[]>("detect_package_manager", { projectPath });

export const detectRunCandidates = (projectPath: string) =>
  invoke<RunCandidate[]>("detect_run_candidates", { projectPath });

export const checkoutDefaultBranchInWorkspace = (workspaceId: string) =>
  invoke<string>("checkout_default_branch_in_workspace", { workspaceId });

export const checkGithubRepo = (path: string) =>
  invoke<boolean>("check_github_repo", { path });

export const discoverSourceControl = () =>
  invoke<ProviderDiagnostic[]>("discover_source_control");

export const checkProviderAuth = (path: string) =>
  invoke<ProviderAuthStatus>("check_provider_auth", { path });

export const getBranchPullRequest = (path: string) =>
  invoke<PullRequestInfo | null>("get_branch_pull_request", { path });

export const createPullRequest = (
  path: string,
  title: string,
  body: string,
  base: string,
  draft: boolean,
) =>
  invoke<PullRequestInfo>("create_pull_request", { path, title, body, base, draft });

export const listPullRequests = (path: string, state: string) =>
  invoke<PullRequestInfo[]>("list_pull_requests", { path, state });

export const getGithubPrByPath = (path: string, prNumber: number) =>
  invoke<PullRequestInfo>("get_github_pr_by_path", { path, prNumber });

export const getGithubPrDiffByPath = (
  path: string,
  prNumber: number,
  full: boolean,
) =>
  invoke<string>("get_github_pr_diff_by_path", { path, prNumber, full });

export const listIncomingPrs = (path: string, baseBranch: string) =>
  invoke<IncomingPrItem[]>("list_incoming_prs", { path, baseBranch });

export const listPrsOverview = (path: string) =>
  invoke<PrsOverview>("list_prs_overview", { path });

/** The expensive half: CI rollup and line counts by pull request number.
 *  Fired behind the listing, and only for roots whose rows came back
 *  with `checks: null`. */
export const listPrsOverviewStats = (path: string) =>
  invoke<PrOverviewStats[]>("list_prs_overview_stats", { path });

export const refreshGithubReadCache = (path: string) =>
  invoke<void>("refresh_github_read_cache", { path });

export const githubRateLimit = (path: string) =>
  invoke<GhRateLimit>("github_rate_limit", { path });

export const mergePullRequest = (
  path: string,
  prNumber: number,
  method: string,
  deleteBranch?: boolean,
  commitTitle?: string | null,
  commitBody?: string | null,
) =>
  invoke("merge_pull_request", {
    path,
    prNumber,
    method,
    deleteBranch,
    commitTitle,
    commitBody,
  });

export const closePullRequest = (path: string, prNumber: number) =>
  invoke("close_pull_request", { path, prNumber });

export const reopenPullRequest = (path: string, prNumber: number) =>
  invoke("reopen_pull_request", { path, prNumber });

export const setPrReady = (path: string, prNumber: number, ready: boolean) =>
  invoke("set_pr_ready", { path, prNumber, ready });

export const updatePullRequest = (
  path: string,
  prNumber: number,
  title: string | null,
  body: string | null,
) => invoke("update_pull_request", { path, prNumber, title, body });

export const requestPrReview = (path: string, prNumber: number, reviewer: string) =>
  invoke("request_pr_review", { path, prNumber, reviewer });

export const getCheckLogExcerpt = (path: string, prNumber: number, checkName: string) =>
  invoke<string>("get_check_log_excerpt", { path, prNumber, checkName });

export const getPullRequestChecks = (path: string, prNumber?: number) =>
  invoke<CheckInfo[]>("get_pull_request_checks", { path, prNumber });

export const getPrReviewComments = (path: string, prNumber?: number) =>
  invoke<ReviewComment[]>("get_pr_review_comments", { path, prNumber });

export const getPrInlineComments = (path: string, prNumber: number) =>
  invoke<InlineReviewComment[]>("get_pr_inline_comments", { path, prNumber });

export const getPrReviewThreads = (path: string, prNumber: number) =>
  invoke<PrReviewThread[]>("get_pr_review_threads", { path, prNumber });

export const replyToPrThread = (
  path: string,
  prNumber: number,
  threadId: string,
  rootCommentId: number | null,
  body: string,
) => invoke("reply_to_pr_thread", { path, prNumber, threadId, rootCommentId, body });

export const setPrThreadResolved = (
  path: string,
  prNumber: number,
  threadId: string,
  resolved: boolean,
) => invoke("set_pr_thread_resolved", { path, prNumber, threadId, resolved });

export const submitPrReview = (path: string, prNumber: number, event: string, body: string) =>
  invoke("submit_pr_review", { path, prNumber, event, body });

export const getPrReviewDiff = (path: string, prNumber: number, expectedHeadSha?: string | null) =>
  invoke<string>("get_pr_review_diff", {
    path, prNumber,
    ...(expectedHeadSha == null ? {} : { expectedHeadSha }),
  });

export const getPrTimeline = (path: string, prNumber: number) =>
  invoke<PrTimelineEvent[]>("get_pr_timeline", { path, prNumber });

export const addPrInlineComment = (
  path: string,
  prNumber: number,
  comment: PrDraftComment,
  commitId: string,
) => invoke("add_pr_inline_comment", { path, prNumber, comment, commitId });

export const submitPrReviewWithComments = (
  path: string,
  prNumber: number,
  event: string,
  body: string,
  comments: PrDraftComment[],
  commitId: string,
) =>
  invoke("submit_pr_review_with_comments", {
    path,
    prNumber,
    event,
    body,
    comments,
    commitId,
  });

export const listGithubIssues = (workspaceId: string, search?: string) =>
  invoke<GitHubIssue[]>("list_github_issues", { workspaceId, search });

export const listGithubIssuesByPath = (path: string, search?: string) =>
  invoke<GitHubIssue[]>("list_github_issues_by_path", { path, search });

export const getGithubIssueByPath = (path: string, issueNumber: number) =>
  invoke<GitHubIssue>("get_github_issue_by_path", { path, issueNumber });

export const getGithubIssue = (workspaceId: string, issueNumber: number) =>
  invoke<GitHubIssue>("get_github_issue", { workspaceId, issueNumber });

export const linkWorkspaceIssue = (workspaceId: string, issueNumber: number) =>
  invoke("link_workspace_issue", { workspaceId, issueNumber });

export const refreshWorkspacePr = (workspaceId: string) =>
  invoke("refresh_workspace_pr", { workspaceId });

export const suggestIssueBranchName = (issueNumber: number, issueTitle: string) =>
  invoke<string>("suggest_issue_branch_name", { issueNumber, issueTitle });

export const dbSetSetting = (key: string, value: string) =>
  invoke("db_set_setting", { key, value });

export const dbDeleteSetting = (key: string) =>
  invoke("db_delete_setting", { key });

export const dbGetAllSettings = () =>
  invoke<Record<string, string>>("db_get_all_settings");

export const dbGetUiState = (key: string) =>
  invoke<string | null>("db_get_ui_state", { key });

export const dbSetUiState = (key: string, value: string) =>
  invoke("db_set_ui_state", { key, value });

export const dbAddRecentProject = (path: string, name: string) =>
  invoke("db_add_recent_project", { path, name });

export const dbGetRecentProjects = (limit?: number) =>
  invoke<Array<{ path: string; name: string; last_opened_at: string }>>("db_get_recent_projects", { limit });

export const checkIsGitRepo = (path: string) =>
  invoke<boolean>("check_is_git_repo", { path });

export const initGitRepoNoCommit = (path: string) =>
  invoke<string>("init_git_repo_no_commit", { path });

export const refreshWorkspaceGitInfo = (workspaceId: string) =>
  invoke("refresh_workspace_git_info", { workspaceId });

export const gitCloneRepo = (url: string, targetDir: string) =>
  invoke<string>("git_clone_repo", { url, targetDir });

export {
  GIT_CLONE_PROGRESS_EVENT,
  onGitCloneProgress,
  type GitCloneProgress,
} from "./events";

export const createEmptyRepo = (parentDir: string, name: string) =>
  invoke<string>("create_empty_repo", { parentDir, name });

export const getGitStatus = (path: string) =>
  invoke<GitFileStatus[]>("get_git_status", { path });

export const getGitDiff = (path: string, file: string, staged: boolean) =>
  invoke<FileDiff>("get_git_diff", { path, file, staged });

export const getBaseBranchDiff = (path: string, baseBranch: string) =>
  invoke<BaseBranchDiff>("get_base_branch_diff", { path, baseBranch });

export const getBaseBranchFileDiff = (path: string, baseBranch: string, file: string) =>
  invoke<FileDiff>("get_base_branch_file_diff", { path, baseBranch, file });

export const getDefaultBranch = (path: string) =>
  invoke<string>("get_default_branch", { path });

export const gitStageFiles = (path: string, files: string[]) =>
  invoke("git_stage_files", { path, files });

export const gitUnstageFiles = (path: string, files: string[]) =>
  invoke("git_unstage_files", { path, files });

export const gitCommitChanges = (path: string, message: string) =>
  invoke("git_commit_changes", { path, message });

export const gitPushChanges = (path: string, setUpstream: boolean = false) =>
  invoke("git_push_changes", { path, setUpstream });

export const getGitBranchInfo = (path: string) =>
  invoke<GitBranchInfo>("get_git_branch_info", { path });

export const gitPullChanges = (path: string) =>
  invoke("git_pull_changes", { path });

export const gitFetchChanges = (path: string) =>
  invoke("git_fetch_changes", { path });

export const gitFetchPrune = (path: string) =>
  invoke("git_fetch_prune", { path });

export const gitStashPush = (path: string, includeUntracked: boolean) =>
  invoke("git_stash_push", { path, includeUntracked });

export const gitStashPop = (path: string) =>
  invoke("git_stash_pop", { path });

export const gitAmendCommit = (path: string, message: string | null = null) =>
  invoke("git_amend_commit", { path, message });

export const gitUndoLastCommit = (path: string) =>
  invoke("git_undo_last_commit", { path });

export const gitDiscardFile = (path: string, file: string) =>
  invoke("git_discard_file", { path, file });

export const gitCommitsAhead = (path: string, base: string, limit: number) =>
  invoke<CommitSummary[]>("git_commits_ahead", { path, base, limit });

export const listBranches = (path: string, remote: boolean) =>
  invoke<string[]>("list_branches", { path, remote });

export const listBranchesDetailed = (path: string) =>
  invoke<BranchDetail[]>("list_branches_detailed", { path });

export const listWorktrees = (path: string) =>
  invoke<WorktreeInfo[]>("list_worktrees", { path });

export const getMergeState = (path: string) =>
  invoke<MergeState>("get_merge_state", { path });

export const abortMerge = (path: string) =>
  invoke("abort_merge", { path });

export const continueMerge = (path: string, message: string) =>
  invoke("continue_merge", { path, message });

export const checkClaudeAvailable = () =>
  invoke<boolean>("check_claude_available");

export const generateAiCommitMessage = (
  path: string,
  cli: string | null = null,
  model: string | null = null,
) => invoke<string>("generate_ai_commit_message", { path, cli, model });

export const generateAiPrDescription = (
  path: string,
  base: string,
  template: string | null,
  cli: string | null = null,
  model: string | null = null,
) =>
  invoke<PrDescriptionDraft>("generate_ai_pr_description", {
    path,
    base,
    template,
    cli,
    model,
  });

export const setAiCommitMessageEnabled = (enabled: boolean) =>
  invoke("set_ai_commit_message_enabled", { enabled });

export const setAiCommitMessageCli = (cli: string | null) =>
  invoke("set_ai_commit_message_cli", { cli });

export const setAiCommitMessageModel = (model: string | null) =>
  invoke("set_ai_commit_message_model", { model });

export const agentBrowserRun = (browserId: string, action: string, params: unknown) =>
  invoke("agent_browser_run", { browserId, action, params });

export interface BrowserPendingConfirmation {
  id: string | null;
  description: string;
  expires_at_ms: number;
}

export const agentBrowserPendingConfirmation = (browserId: string) =>
  invoke<BrowserPendingConfirmation | null>("agent_browser_pending_confirmation", { browserId });

export const agentBrowserRespondConfirmation = (browserId: string, id: string, approve: boolean) =>
  invoke<BrowserPendingConfirmation | null>("agent_browser_respond_confirmation", { browserId, id, approve });

export const startBrowserStream = (browserId: string) =>
  invoke<string>("start_browser_stream", { browserId });

export type BrowserPresetNavigationResult = "completed" | "pending" | "failed";
export type BrowserPresetNavigationStatus = BrowserPresetNavigationResult | "approval_pending";

export const ensureBrowserPresetNavigation = (browserId: string, url: string, retryFailed = false) =>
  invoke<BrowserPresetNavigationResult>("ensure_browser_preset_navigation", { browserId, url, retryFailed });

export const browserPresetNavigationStatus = (browserId: string) =>
  invoke<BrowserPresetNavigationStatus | null>("browser_preset_navigation_status", { browserId });

export interface BrowserStreamBridgeEndpoints {
  ws_url: string;
  http_base: string;
}

export const browserStreamBridgeEndpoints = (browserId: string) =>
  invoke<BrowserStreamBridgeEndpoints>("browser_stream_bridge_endpoints", { browserId });

export const getBrowserDataSize = () =>
  invoke<number>("get_browser_data_size");

export const clearBrowserCookies = () =>
  invoke<void>("clear_browser_cookies");

export const clearAllBrowserData = () =>
  invoke<void>("clear_all_browser_data");

export const getCurrentTheme = () =>
  invoke<ThemeColors>("get_current_theme");

export const getPresets = () =>
  invoke<PresetStoreSnapshot>("get_presets");

export const getPresetAvailability = () =>
  invoke<Record<string, boolean>>("get_preset_availability");

export const createPreset = (params: {
  name: string;
  description: string | null;
  commands: string[];
  workingDirectory: string | null;
  launchMode: LaunchMode;
  pinned: boolean;
  icon: string | null;
  launchConfig?: PresetLaunchConfig | null;
}) =>
  invoke<string>("create_preset", params);

export const updatePreset = (params: {
  id: string;
  name: string;
  description: string | null;
  commands: string[];
  workingDirectory: string | null;
  launchMode: LaunchMode;
  icon: string | null;
  autoRunOnWorkspace?: boolean;
  autoRunOnNewTab?: boolean;
  launchConfig?: PresetLaunchConfig | null;
  clearLaunchConfig?: boolean;
}) =>
  invoke("update_preset", params);

export const deletePreset = (id: string) =>
  invoke("delete_preset", { id });

export const setPresetPinned = (id: string, pinned: boolean) =>
  invoke("set_preset_pinned", { id, pinned });

export const applyPreset = async (
  workspaceId: string,
  presetId: string,
  overrideMode?: LaunchMode | "current_terminal" | "existing_panes",
  initialPrompt?: string | null,
  modelSelection?: ModelSelection | null,
  freshTerminal?: boolean,
  targetTabId?: string,
) => {
  const sequence = beginRemoteNavigation();
  const partial = await invoke<PartialPresetLaunchResponse | null>("apply_preset", {
    workspaceId,
    presetId,
    overrideMode,
    initialPrompt,
    modelSelection: modelSelection ?? null,
    ...(freshTerminal !== undefined ? { freshTerminal } : {}),
    ...(targetTabId !== undefined ? { targetTabId } : {}),
  });
  if (isRemoteClient()) {
    try {
      await refreshRemoteWorkspaceView(workspaceId, targetTabId, undefined, sequence);
    } catch {
    }
  }
  if (partial) throw new PartialPresetLaunchError(partial);
};

export const setPresetBarVisible = (visible: boolean) =>
  invoke("set_preset_bar_visible", { visible });

export const reorderPresets = (presetId: string, targetIndex: number) =>
  invoke("reorder_presets", { presetId, targetIndex });

export const writeToPty = (sessionId: string, data: string) =>
  invoke("write_to_pty", { data, sessionId });

export const resizePty = (sessionId: string, cols: number, rows: number) =>
  invoke("resize_pty", { cols, rows, sessionId });

export const clearAgentStatus = (sessionId: string) =>
  invoke("clear_agent_status", { sessionId });

export const detachPtyOutput = (sessionId: string, generation?: number) =>
  invoke("detach_pty_output", { sessionId, generation });

export const pausePtyOutput = (sessionId: string, generation?: number) =>
  invoke("pause_pty_output", { sessionId, generation });

export const resumePtyOutput = (sessionId: string, generation?: number) =>
  invoke("resume_pty_output", { sessionId, generation });

export const terminalSessionCwds = (sessionIds: string[]) =>
  invoke<Record<string, string>>("terminal_session_cwds", { sessionIds });

export const terminalForegroundJobs = (sessionIds: string[]) =>
  invoke<Record<string, string>>("terminal_foreground_jobs", { sessionIds });

export const attachPtyOutput = (
  sessionId: string,
  channel: Channel<unknown>,
  skipPending?: boolean,
) =>
  invoke<number | undefined>("attach_pty_output", {
    channel,
    sessionId,
    skipPending,
  });

export const getTerminalStatus = (sessionId: string) =>
  invoke<TerminalStatusPayload>("get_terminal_status", { sessionId });

export interface ScrollbackPayload {
  pane_id: string;
  session_id: string;
  workspace_id: string;
  working_directory: string;
  original_command: string | null;
  cols: number;
  rows: number;
  data: string;
  adapter_captures: Record<string, string>;
  adapter_id: string | null;
  alternate_buffer: boolean;
}

export interface ScrollbackMeta {
  pane_id: string;
  session_id: string;
  workspace_id: string;
  working_directory: string;
  original_command: string | null;
  cols: number;
  rows: number;
  adapter_captures: Record<string, string>;
  adapter_id: string | null;
  alternate_buffer: boolean;
  saved_at: number;
}

export interface ScrollbackRestore {
  data: string;
  meta: ScrollbackMeta;
}

export const saveTerminalScrollback = (payload: ScrollbackPayload) =>
  invoke("save_terminal_scrollback", { payload });

export const getTerminalScrollback = (workspaceId: string, paneId: string) =>
  invoke<ScrollbackRestore | null>("get_terminal_scrollback", { workspaceId, paneId });

export const cacheTerminalScrollback = (payload: ScrollbackPayload) =>
  invoke("cache_terminal_scrollback", { payload });

export const uncacheTerminalScrollback = (sessionId: string) =>
  invoke("uncache_terminal_scrollback", { sessionId });

export const flushScrollbackCache = () =>
  invoke<number>("flush_scrollback_cache");

export const searchInFiles = (
  path: string,
  query: string,
  regex: boolean,
  caseSensitive: boolean,
  maxResults: number,
) =>
  invoke<SearchResult[]>("search_in_files", { path, query, regex, caseSensitive, maxResults });

export const searchFileNames = (path: string, query: string, maxResults: number) =>
  invoke<string[]>("search_file_names", { path, query, maxResults });

export const listDirectory = (path: string, showHidden?: boolean) =>
  invoke<FileEntry[]>("list_directory", { path, showHidden });

export const fileExists = (path: string) =>
  invoke<boolean>("file_exists", { path });

export const readFile = (path: string) =>
  invoke<string>("read_file", { path });

export const writeFile = (path: string, content: string) =>
  invoke<void>("write_file", { path, content });

export const fileSignature = (path: string) =>
  invoke<string>("file_signature", { path });

export const grepCountPattern = (cwd: string, pattern: string) =>
  invoke<number>("grep_count_pattern", { cwd, pattern });

export const pasteClipboardImageToFile = (): Promise<string> =>
  invoke<string>("paste_clipboard_image_to_file");

/// Read the OS clipboard as an image, encode it as PNG, and return the
/// encoded bytes + MIME directly (no temp file).
///
/// This is the agent-chat sibling of `pasteClipboardImageToFile`. The
/// chat composer stages image bytes in memory rather than a filesystem
/// path, so we ship the encoded PNG across IPC once (Rust→JS) instead
/// of writing a temp file the composer would then have to read back and
/// clean up. Throws when the clipboard holds no image (e.g. text-only),
/// which the caller should treat as "let the default paste run".
///
/// WebKit hands the serialized `Vec<u8>` back as a `number[]`, so we
/// rewrap it in a `Uint8Array` before returning.
export interface ClipboardImagePayload {
  bytes: Uint8Array<ArrayBuffer>;
  mime: string;
}
export const pasteClipboardImage = async (): Promise<ClipboardImagePayload> => {
  const raw = await invoke<{ bytes: number[]; mime: string }>(
    "paste_clipboard_image",
  );
  return { bytes: new Uint8Array(raw.bytes), mime: raw.mime };
};

export const pickFolderDialog = (title: string) =>
  invoke<string | null>("pick_folder_dialog", { title });

export const pickFilesDialog = (title?: string) =>
  invoke<string[]>("pick_files_dialog", { title: title ?? null });

export interface SaveDialogOptions {
  title?: string;
  defaultFilename?: string;
  filterName?: string;
  filterExtensions?: string[];
}
export const pickSaveFileDialog = (opts: SaveDialogOptions = {}) =>
  invoke<string | null>("pick_save_file_dialog", {
    title: opts.title ?? null,
    defaultFilename: opts.defaultFilename ?? null,
    filterName: opts.filterName ?? null,
    filterExtensions: opts.filterExtensions ?? null,
  });

export interface OpenDialogOptions {
  title?: string;
  filterName?: string;
  filterExtensions?: string[];
}
export const pickOpenFileDialog = (opts: OpenDialogOptions = {}) =>
  invoke<string | null>("pick_open_file_dialog", {
    title: opts.title ?? null,
    filterName: opts.filterName ?? null,
    filterExtensions: opts.filterExtensions ?? null,
  });

export const getPackageFormat = () =>
  invoke<string>("get_package_format");

export interface AgentChatStartSessionInput {
  thread_id: string;
  cwd: string;
  model: string | null;
  resume_cursor: unknown | null;
  fresh_session?: boolean;
  permission_mode: string | null;
  effort?: string | null;
  context_window?: string | null;
  service_tier?: string;
  additional_directories: string[];
  env: Record<string, string> | null;
  extra?: unknown;
}

export interface AgentChatSendTurnInput {
  input_source?: "desktop" | "web" | "phone";
  delivery?: MessageDelivery;
  thread_id: string;
  text: string;
  display_text?: string | null;
  skill_ids?: string[];
  skill_text?: string | null;
  include_plugins?: boolean;
  images?: Array<{ path: string; media_type: string }>;
  model_override: string | null;
  effort_override?: string | null;
  permission_mode_override?: string | null;
  client_nonce?: string | null;
}

export interface TurnStartResult {
  steered?: boolean;
  turn_id: string;
  queued_id: string | null;
}

export const getHomeDir = () => invoke<string>("get_home_dir");

export const agentChatCreatePane = async (
  workspaceId: string,
  provider: AgentChatProviderKind | null = null,
  cwd: string | null = null,
  launchMode: LaunchMode | null = null,
  threadId: string | null = null,
  select?: boolean,
) => {
  const sequence = select !== false ? beginRemoteNavigation() : undefined;
  const id = await invoke<string>("agent_chat_create_pane", {
    workspaceId,
    provider,
    cwd,
    launchMode,
    threadId,
    ...(select !== undefined ? { select } : {}),
  });
  if (isRemoteClient() && sequence !== undefined) await refreshRemoteWorkspaceView(workspaceId, undefined, id, sequence);
  return id;
};

export const agentChatStartSession = async (
  paneId: string,
  provider: AgentChatProviderKind,
  input: AgentChatStartSessionInput,
  expectedThread: string | null = null,
  switchFrom: ProviderSwitchFrom | null = null,
) => {
  let acpStartEpoch: number | undefined;
  if (provider === "hermes") {
    const { useHermes } = await import("@/stores/hermes-store");
    const profile = useHermes.getState().selections[input.thread_id];
    if (profile) input = { ...input, permission_mode: useHermes.getState().modes[input.thread_id] ?? input.permission_mode, extra: { ...(typeof input.extra === "object" ? input.extra : {}), hermes_profile: profile } };
  }
  if (provider === "claude" || provider === "codex") {
    const { withAccountPick } = await import("@/stores/provider-accounts-store");
    input = withAccountPick(provider, input);
  }
  if (provider === "acp") {
    const { useCustomAcp, acpLifecycleEpoch } = await import("@/stores/custom-acp-store");
    const state = useCustomAcp.getState();
    const binding = await state.restore(input.thread_id);
    const extra: Record<string, unknown> = input.extra && typeof input.extra === "object" && !Array.isArray(input.extra) ? input.extra as Record<string, unknown> : {};
    const explicitId = typeof extra.acp_agent_id === "string" ? extra.acp_agent_id : null;
    if (binding && explicitId !== null && explicitId !== binding.agent_id) throw new Error("This thread is bound to a different custom agent.");
    const agentId = binding?.agent_id ?? explicitId ?? useCustomAcp.getState().selections[input.thread_id];
    if (!agentId) throw new Error("Choose a custom agent before starting this chat.");
    input = { ...input, permission_mode: null, extra: { ...(input.extra && typeof input.extra === "object" && !Array.isArray(input.extra) ? input.extra : {}), acp_agent_id: agentId } };
    acpStartEpoch = acpLifecycleEpoch(input.thread_id);
  }
  const threadId = switchFrom
    ? await invoke<string>("agent_chat_switch_provider", { paneId, fromProvider: switchFrom.provider, provider, input, utilitySelection: switchFrom.utilitySelection })
    : await invoke<string>("agent_chat_start_session", { paneId, provider, input, expectedThread });
  if (provider === "acp") {
    const { useCustomAcp } = await import("@/stores/custom-acp-store");
    const binding = await useCustomAcp.getState().restore(threadId);
    if (!binding) throw new Error("Custom agent session started, but its durable binding could not be verified. Reopen this chat before sending.");
    useCustomAcp.getState().markLive(threadId, true, acpStartEpoch);
  }
  return threadId;
};

export const agentChatSendTurn = (
  provider: AgentChatProviderKind,
  input: AgentChatSendTurnInput,
) => invoke<TurnStartResult>("agent_chat_send_turn", {
  provider,
  input: { ...input, input_source: isRemoteClient() && window.matchMedia("(max-width: 767px)").matches ? "phone" : undefined },
});

export const stageChatImage = async (
  bytes: Uint8Array,
  mime: string,
): Promise<{ path: string; media_type: string }> => {
  if (isRemoteClient()) {
    return await invoke<{ path: string; media_type: string }>(
      "agent_chat_stage_image",
      { bytes_base64: bytesToBase64(bytes), media_type: mime },
    );
  }
  try {
    return await invoke<{ path: string; media_type: string }>(
      "agent_chat_stage_image",
      bytes,
      { headers: { "x-media-type": mime } },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes("expected a raw image body")) throw err;
    return await invoke<{ path: string; media_type: string }>(
      "agent_chat_stage_image",
      {
        bytes_base64: bytesToBase64(bytes),
        media_type: mime,
      },
    );
  }
};

export const discardStagedChatImage = (path: string) =>
  invoke<void>("agent_chat_discard_staged_image", { path });

export const readChatImage = async (
  path: string,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; media_type: string }> => {
  const res = await invoke<{ bytes: number[]; media_type: string }>(
    "agent_chat_read_image",
    { path },
  );
  return { bytes: new Uint8Array(res.bytes), media_type: res.media_type };
};

export const readLocalChatImage = async (
  path: string,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; media_type: string }> => {
  const res = await invoke<{ bytes: number[]; media_type: string }>(
    "agent_chat_read_local_image",
    { path },
  );
  return { bytes: new Uint8Array(res.bytes), media_type: res.media_type };
};

export const primeChatMcp = () => invoke<void>("agent_chat_prime_mcp");

export const agentChatInterruptTurn = (
  provider: AgentChatProviderKind,
  threadId: string,
  turnId: string | null = null,
) =>
  invoke<boolean>("agent_chat_interrupt_turn", {
    provider,
    threadId,
    turnId,
  });

export const agentChatResumeAfterUsageLimit = (
  provider: AgentChatProviderKind,
  threadId: string,
) =>
  invoke<void>("agent_chat_resume_after_usage_limit", { provider, threadId });

export const agentChatCancelUsageResume = (
  provider: AgentChatProviderKind,
  threadId: string,
) => invoke<void>("agent_chat_cancel_usage_resume", { provider, threadId });

export const agentChatStopMonitoring = (
  provider: AgentChatProviderKind,
  threadId: string | null,
  paneId: string,
) =>
  invoke<void>("agent_chat_stop_monitoring", {
    provider,
    threadId,
    paneId,
  });

export const agentChatTurnActive = (
  provider: AgentChatProviderKind,
  threadId: string,
) =>
  invoke<boolean>("agent_chat_turn_active", {
    provider,
    threadId,
  });

export const agentChatCancelQueuedTurn = (
  provider: AgentChatProviderKind,
  threadId: string,
  queuedId: string,
) =>
  invoke<boolean>("agent_chat_cancel_queued_turn", {
    provider,
    threadId,
    queuedId,
  });

export const agentChatSendQueuedTurnNow = (
  provider: AgentChatProviderKind,
  threadId: string,
  queuedId: string,
  delivery: "steer" | "interrupt" = "interrupt",
) =>
  invoke<void>("agent_chat_send_queued_turn_now", {
    provider,
    threadId,
    queuedId,
    delivery,
  });

export const agentChatRespondToRequest = (
  provider: AgentChatProviderKind,
  threadId: string,
  requestId: string,
  decision: ApprovalDecision,
) =>
  invoke<void>("agent_chat_respond_to_request", {
    provider,
    threadId,
    requestId,
    decision,
  });

export const agentChatSetModel = (
  provider: AgentChatProviderKind,
  threadId: string,
  model: string | null,
) => invoke<void>("agent_chat_set_model", { provider, threadId, model });

export const agentChatSetServiceTier = (
  provider: AgentChatProviderKind,
  threadId: string,
  serviceTier: string,
) => invoke<void>("agent_chat_set_service_tier", { provider, threadId, serviceTier });

export const agentChatSetPermissionMode = (
  provider: AgentChatProviderKind,
  threadId: string,
  mode: string,
) =>
  invoke<void>("agent_chat_set_permission_mode", {
    provider,
    threadId,
    mode,
  });

export function agentChatStartFreshWithSummary(threadId: string, failedTurn: string) {
  return invoke<void>("agent_chat_start_fresh_with_summary", { threadId, failedTurn });
}

export const agentChatStopSession = async (
  provider: AgentChatProviderKind,
  threadId: string,
) => {
  await invoke<void>("agent_chat_stop_session", { provider, threadId });
  if (provider === "acp") {
    const { useCustomAcp } = await import("@/stores/custom-acp-store");
    useCustomAcp.getState().markLive(threadId, false);
  }
};

export interface AgentChatSessionRecord {
  imported_from?: string | null;
  thread_id: string;
  sdk_session_id: string | null;
  codex_tool_catalog_key?: string | null;
  workspace_id: string;
  cwd: string | null;
  provider: AgentChatProviderKind;
  title: string | null;
  created_at: string;
  last_active_at: string;
  model: string | null;
  effort: string | null;
  context_window: string | null;
  permission_mode: string | null;
  service_tier?: string;
}

export interface AgentChatSessionMention {
  thread_id: string;
  workspace_id: string;
  cwd: string | null;
  provider: string;
  title: string | null;
  last_active_at: string;
  preview: string;
  message_count: number;
}

export interface AgentChatSessionContext {
  thread_id: string;
  workspace_id: string;
  cwd: string | null;
  provider: string;
  title: string | null;
  last_active_at: string;
  content: string;
  message_count: number;
  included_message_count: number;
  truncated: boolean;
  handoff_kind: "summary" | "direct";
  summary_cached: boolean;
  summary_error: string | null;
  summarizer_provider: string | null;
  summarizer_model: string | null;
  summarizer_effort: string | null;
  revision_message_id: number;
  full_history_available: boolean;
}

export interface UtilityModelSelection {
  provider: AgentChatProviderKind;
  model: string;
  effort: string | null;
}

/** One SQLite FTS5 hit in the persisted conversation store. A content hit
 * carries the durable message row id used for transcript deep-linking; a
 * title-only hit carries `null` and opens at the start of the thread. */
export interface AgentChatSearchResult {
  message_id: number | null;
  thread_id: string;
  workspace_id: string;
  cwd: string | null;
  provider: AgentChatProviderKind;
  session_title: string | null;
  role: "user" | "assistant" | "title";
  turn_id: string | null;
  snippet: string;
  created_at: string;
}

export interface OpenAgentChatSearchResult {
  pane_id: string;
  workspace_id: string;
}

export interface AgentChatSessionConfigUpdate {
  model?: string | null;
  effort?: string | null;
  context_window?: string | null;
  permission_mode?: string | null;
  service_tier?: string;
}

export const agentChatListSessions = (
  workspaceId: string,
  cwd: string | null = null,
  limit: number | null = null,
) =>
  invoke<AgentChatSessionRecord[]>("agent_chat_list_sessions", {
    workspaceId,
    cwd,
    limit,
  });

export const agentChatListSessionMentions = (
  workspaceId: string,
  currentCwd: string | null,
  excludeThreadId: string | null,
  limit = 30,
) =>
  invoke<AgentChatSessionMention[]>("agent_chat_list_session_mentions", {
    workspaceId,
    currentCwd,
    excludeThreadId,
    limit,
  });

export const agentChatGetSessionContext = (
  workspaceId: string,
  threadId: string,
  utilitySelection: UtilityModelSelection | null = null,
) =>
  invoke<AgentChatSessionContext>("agent_chat_get_session_context", {
    workspaceId,
    threadId,
    utilitySelection,
  });

export const agentChatSearch = (
  query: string,
  workspaceIds: string[],
  limit = 12,
) =>
  invoke<AgentChatSearchResult[]>("agent_chat_search", {
    query,
    workspaceIds,
    limit,
  });

export interface LocalChatSession {
  source_id: string;
  provider: "claude" | "codex";
  title: string;
  cwd: string;
  last_active_at: string;
  message_count: number;
  already_imported: boolean;
}

export interface LocalChatScanResult {
  sessions: LocalChatSession[];
  warnings: string[];
}

export interface LocalChatImportResult {
  imported: { source_id: string; thread_id: string; workspace_id: string }[];
  skipped: number;
  warnings: string[];
}

export const agentChatScanLocalSessions = async () => {
  if (isRemoteClient()) throw new Error("Recent chat import is available on the local desktop only.");
  return invoke<LocalChatScanResult>("agent_chat_scan_local_sessions");
};

export const agentChatImportLocalSessions = async (sourceIds: string[]) => {
  if (isRemoteClient()) throw new Error("Recent chat import is available on the local desktop only.");
  return invoke<LocalChatImportResult>("agent_chat_import_local_sessions", { sourceIds });
};

export const agentChatOpenSearchResult = async (threadId: string, sequence = beginRemoteNavigation()) => {
  const opened = await invoke<OpenAgentChatSearchResult>("agent_chat_open_search_result", {
    threadId,
  });
  if (isRemoteClient()) {
    await refreshRemoteWorkspaceView(opened.workspace_id, undefined, opened.pane_id, sequence);
  }
  return opened;
};

export const agentChatDeleteSession = (threadId: string) =>
  invoke<void>("agent_chat_delete_session", { threadId });

export const agentChatGetSession = (threadId: string) =>
  invoke<AgentChatSessionRecord | null>("agent_chat_get_session", {
    threadId,
  });

export const agentChatUpdateSessionConfig = (
  threadId: string,
  config: AgentChatSessionConfigUpdate,
) =>
  invoke<void>("agent_chat_update_session_config", { threadId, config });

export const agentChatListMessages = (threadId: string) =>
  invoke<string[]>("agent_chat_list_messages", { threadId });

export interface AgentChatMessageRow {
  id: number;
  payload: string;
  created_at_ms?: number;
}

export const agentChatListMessagesAfter = (
  threadId: string,
  afterId: number | null,
) =>
  invoke<AgentChatMessageRow[]>("agent_chat_list_messages_after", {
    threadId,
    afterId,
  });

export const agentChatThreadHeadId = (threadId: string) =>
  invoke<number | null>("agent_chat_thread_head_id", { threadId });

export interface AgentChatMessageTail {
  rows: AgentChatMessageRow[];
  total_rows: number;
  complete: boolean;
}

export const agentChatListMessagesTail = (threadId: string, limit: number) =>
  invoke<AgentChatMessageTail>("agent_chat_list_messages_tail", {
    threadId,
    limit,
  });

export const agentChatListMessagesBefore = (
  threadId: string,
  beforeId: number,
  limit: number,
) =>
  invoke<AgentChatMessageRow[]>("agent_chat_list_messages_before", {
    threadId,
    beforeId,
    limit,
  });

export const agentChatGetToolResult = (rowId: number) =>
  invoke<string>("agent_chat_get_tool_result", { rowId });

export const agentChatGetToolResultImage = (rowId: number, pointer: string, inline = false) =>
  invoke<{ src: string; local: boolean }>("agent_chat_get_tool_result_image", { rowId, pointer, inline });

export interface AgentChatTurnCheckpointRecord {
  thread_id: string;
  workspace_id: string;
  repo_path: string;
  turn_index: number;
  client_nonce: string | null;
  transcript_cutoff_id: number;
  ref_name: string;
  snapshot_commit: string;
  head_commit: string;
  branch: string | null;
  created_at: string;
}

export const agentChatListTurnCheckpoints = (threadId: string) =>
  invoke<AgentChatTurnCheckpointRecord[]>(
    "agent_chat_list_turn_checkpoints",
    { threadId },
  );

export const agentChatRevertTurnCheckpoint = (
  threadId: string,
  turnIndex: number,
  restoreFiles: boolean,
) =>
  invoke<AgentChatTurnCheckpointRecord[]>(
    "agent_chat_revert_turn_checkpoint",
    { threadId, turnIndex, restoreFiles },
  );

export const agentChatUndoTurnRevert = (threadId: string) =>
  invoke<void>("agent_chat_undo_turn_revert", { threadId });

export const agentChatGetTurnDiff = (threadId: string, turnId: string) =>
  invoke<AgentChatTurnDiff | null>("agent_chat_get_turn_diff", {
    threadId,
    turnId,
  });

/**
 * Register a per-thread `Channel` that receives every live
 * `AgentChatEventPayload` for `threadId` — including the
 * high-frequency `content_delta` token stream. Mirrors the PTY
 * `attach_pty_output` pattern: Channels are Tauri's high-throughput
 * streaming primitive, unlike the broadcast event bus.
 *
 * Returns the attach generation. Pass it back to
 * `detachAgentChatOutput` on teardown so a stale detach (unmount
 * racing a remount) can never clobber a newer pane's channel.
 *
 * The channel carries live events only: late-attaching / resumed
 * panes rebuild history via `agentChatListMessages` hydrate.
 */
export const attachAgentChatOutput = (
  threadId: string,
  channel: Channel<AgentChatEventPayload>,
) => invoke<number>("attach_agent_chat_output", { threadId, channel });

export const detachAgentChatOutput = (
  threadId: string,
  generation: number,
) => invoke<void>("detach_agent_chat_output", { threadId, generation });

export interface PermissionRule {
  tool_name: string;
  rule_content: string | null;
  behavior: "allow" | "deny" | "ask";
  scope: "user" | "project" | "local";
  source_path: string;
}

export interface ToolPermissionList {
  rules: PermissionRule[];
  scope_errors: { scope: PermissionRule["scope"]; message: string }[];
  read_only_scopes?: PermissionRule["scope"][];
}

export const listToolPermissions = async (
  projectRoot: string | null,
): Promise<ToolPermissionList> => {
  const result = await invoke<ToolPermissionList | PermissionRule[]>(
    "list_tool_permissions",
    { projectRoot, includeScopeErrors: true },
  );
  return Array.isArray(result) ? { rules: result, scope_errors: [] } : result;
};

export const removeToolPermission = (
  rule: PermissionRule,
  projectRoot: string | null,
) =>
  invoke<void>("remove_tool_permission", { rule, projectRoot });

export interface UsageBucketSlice {
  tokens: number;
  cost_usd: number;
}

export interface UsageBucket {
  start_ms: number;
  label: string;
  sub_label: string;
  providers: Record<string, UsageBucketSlice>;
}

export interface UsageModel {
  model: string;
  tokens: number;
  cost_usd: number;
  subagent_tokens: number;
}

export interface UsageProvider {
  provider: AgentChatProviderKind | string;
  tokens: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  session_count: number;
  models: UsageModel[];
}

export interface UsageTotals {
  estimated_cost_usd: number;
  total_tokens: number;
  cache_read_share: number;
  session_count: number;
}

export type PlanWindowKind =
  | "five_hour"
  | "seven_day"
  | "seven_day_opus"
  | "seven_day_sonnet"
  | "overage"
  | "other";

export type PlanAuthMode = "subscription" | "api_key";

export interface PlanUsageWindow {
  kind: PlanWindowKind;
  used_pct: number;
  resets_at_ms: number | null;
  label?: string | null;
  window_mins?: number | null;
}

export interface ProviderQuota {
  windows: PlanUsageWindow[];
  plan_label?: string | null;
  auth_mode?: PlanAuthMode | null;
  received_at_ms: number;
}

export interface UsageComposition {
  processed_tokens: number;
  cache_read_tokens: number;
  cache_read_share_of_input: number;
  input_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_savings_usd: number;
  cache_savings_multiplier: number | null;
}

export interface CostConfidence {
  provider_reported_share: number;
  table_priced_share: number;
  override_priced_share: number;
  unpriced_token_share: number;
  cache_savings_usd: number;
}

export interface CategoryCost {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  unsplit: number;
}

export interface PriceOverride {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

export interface CostSources {
  provider_usd: number;
  table_usd: number;
  override_usd: number;
}

export interface CacheSavings {
  savings_usd: number;
  uncached_usd: number;
  cached_usd: number;
}

export interface FlatModelUsage {
  provider: string;
  model: string;
  tokens: number;
  cost_usd: number;
  priced: boolean;
  provider_reported: boolean;
  price_overridden: boolean;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  unpriced_tokens: number;
  session_count: number;
  category_cost: CategoryCost;
  rates: PriceOverride | null;
  cost_sources: CostSources;
  cache_savings: CacheSavings;
  buckets: UsageBucketSlice[];
}

export interface UsageSummary {
  period: UsagePeriod;
  start_ms: number;
  end_ms: number;
  buckets: UsageBucket[];
  providers: UsageProvider[];
  totals: UsageTotals;
  composition: UsageComposition;
  category_cost: CategoryCost;
  confidence: CostConfidence;
  models: FlatModelUsage[];
  quota: Record<string, ProviderQuota>;
  accounts?: AccountUsage[];
  synced_at_ms: number;
}

export type UsagePeriod = "today" | "7d" | "30d" | "90d";

function localTzOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

export const usageSummary = (period: UsagePeriod) =>
  invoke<UsageSummary>("usage_summary", {
    period,
    tzOffsetMinutes: localTzOffsetMinutes(),
  });

export const usageExportCsv = (period: UsagePeriod) =>
  invoke<string>("usage_export_csv", {
    period,
    tzOffsetMinutes: localTzOffsetMinutes(),
  });

export interface UsageImportReport {
  files_scanned: number;
  sessions_found: number;
  rows_updated: number;
  reimported: boolean;
}

export const usageScanProviderHistory = () =>
  invoke<UsageImportReport>("usage_scan_provider_history");

export type QuotaProbeOutcome =
  | "ok"
  | "unavailable"
  | "failed"
  | "not_installed";

export interface QuotaProbeStatus {
  provider: string;
  outcome: QuotaProbeOutcome;
  message?: string;
}

export interface QuotaRefreshReport {
  quota: Record<string, ProviderQuota>;
  statuses: QuotaProbeStatus[];
  refreshed_at_ms: number;
}

export const usageRefreshQuota = () =>
  invoke<QuotaRefreshReport>("usage_refresh_quota");

export const usagePriceOverrides = () =>
  invoke<Record<string, PriceOverride>>("usage_price_overrides");

export const usageSetPriceOverride = (model: string, price: PriceOverride | null) =>
  invoke<Record<string, PriceOverride>>("usage_set_price_override", {
    model,
    price,
  });

export type SkillProvider = "claude" | "codex" | "opencode" | "codemux";
export type SkillScope =
  | "user"
  | "project"
  | "plugin"
  | "managed"
  | "admin"
  | "system"
  | "configured";
export type SkillCompatibility = "compatible" | "soft-warn" | "hard-warn";
export type SkillAvailability =
  | "native"
  | "explicit-portable"
  | "native-only"
  | "unavailable";
export type SkillInvocationKind =
  | "native-command"
  | "codex-skill-item"
  | "prompt-prefix"
  | "none";
export type SkillProvenance = "filesystem" | "provider_catalog";

export interface SkillProjection {
  targetProvider: SkillProvider;
  availability: SkillAvailability;
  compatibility: SkillCompatibility;
  reasons: string[];
  invocation: SkillInvocationKind;
}

export interface Skill {
  id: string;
  preferenceId?: string;
  name: string;
  description: string | null;
  provider: SkillProvider;
  scope: SkillScope;
  skillDir: string;
  filePath: string;
  body: string;
  rawFrontmatter: unknown;
  bundledFiles: string[];
  compatibility: SkillCompatibility;
  compatibilitySignals: string[];
  symlinked: boolean;
  pluginSlug: string | null;
  provenance?: SkillProvenance;
  readable?: boolean;
  sourceEnabled?: boolean;
  validationError?: string | null;
  projections?: SkillProjection[];
}

export interface SkillAdapterError {
  provider: SkillProvider;
  message: string;
}

export interface SkillInventory {
  skills: Skill[];
  errors: SkillAdapterError[];
}

export const listSkills = (
  projectRoot: string | null,
  includePlugins: boolean,
  force = false,
) => invoke<SkillInventory>("list_skills", { projectRoot, includePlugins, force });

/** One provider-native slash command (e.g. Claude Code's `/compact`,
 *  `/init`, `/review`, or a custom `.claude/commands` entry).
 *  Discovered live from the provider — never hardcoded. Selecting one
 *  inserts the literal `/name ` text into the draft; the provider
 *  interprets the leading slash itself at send time. */
export interface ProviderSlashCommand {
  name: string;
  description: string;
  argumentHint: string;
}

export interface NativeHook {
  key: string;
  currentHash: string;
  enabled: boolean;
  isManaged: boolean;
  trustStatus: "managed" | "trusted" | "untrusted" | "modified";
  eventName: string;
  handlerType: string;
  source: string;
  sourcePath: string;
  command?: string;
  server?: string;
  tool?: string;
  matcher?: string | null;
  statusMessage?: string | null;
  timeoutSec: number;
  additionalContextLimit?: number | null;
  async?: boolean;
}

export interface NativeHooksList {
  cwd: string;
  hooks: NativeHook[];
  warnings: string[];
  errors: { path: string; message: string }[];
}

export type NativeHookUpdate =
  | { action: "trust"; key: string; hash: string }
  | { action: "setEnabled"; key: string; hash: string; enabled: boolean };

export const agentChatHooks = (
  provider: AgentChatProviderKind,
  cwd: string | null,
  threadId: string | null,
  update: NativeHookUpdate | null = null,
) => invoke<NativeHooksList>("agent_chat_hooks", { provider, cwd, threadId, update });

export const listChatSlashCommands = (
  provider: AgentChatProviderKind,
  cwd: string | null,
  force = false,
  threadId: string | null = null,
) =>
  invoke<ProviderSlashCommand[]>("list_chat_slash_commands", {
    provider,
    cwd,
    force,
    threadId,
  });

export const startSkillsWatcher = (
  projectRoot: string | null,
  includePlugins: boolean,
) =>
  invoke<number>("start_skills_watcher", { projectRoot, includePlugins });

export const SKILLS_CHANGED_EVENT = "skills-changed";

export type McpConfigSource =
  | "codemux"
  | "plugin"
  | "codemuxUser"
  | "codemuxProject"
  | "claudeUser"
  | "claudeLocal"
  | "claudeProject"
  | "cursorUser"
  | "cursorProject"
  | "codexUser"
  | "openCodeUser"
  | "openCodeProject";

export type McpTransport = "stdio" | "http";

export interface McpServerConfig {
  id: string;
  name: string;
  sources: McpConfigSource[];
  command: string;
  args: string[];
  env: Record<string, string>;
  disabled: boolean;
  transport: McpTransport;
  raw: unknown;
}

export const listMcpServers = (
  projectRoot: string | null,
) => invoke<McpServerConfig[]>("list_mcp_servers", { projectRoot });

export const MCP_CODEMUX_SELF_ID = "codemux-self";

/** Tauri event fired whenever an MCP server transitions state. Payload
 *  is a single `McpServerRuntime`. The Settings panel listens to update
 *  the relevant row without polling. */
export const MCP_STATUS_CHANGED_EVENT = "mcp-status-changed";

export type McpServerStatus =
  | { kind: "discovered" }
  | { kind: "needsApproval"; fingerprint?: string; summary?: string }
  | { kind: "starting" }
  | { kind: "stopping" }
  | { kind: "running"; toolCount: number }
  | { kind: "errored"; message: string }
  | { kind: "stopped" };

export interface McpServerRuntime {
  id: string;
  name: string;
  status: McpServerStatus;
  toolsCount: number;
  errorMessage: string | null;
  stderrTail: string | null;
  startedAtMs: number | null;
}

export interface McpTool {
  name: string;
  prefixedName: string;
  description: string | null;
  inputSchema: unknown;
  serverId: string;
}

export const getMcpRuntimeStatus = () =>
  invoke<McpServerRuntime[]>("get_mcp_runtime_status");

export const setMcpDisabledIds = (ids: string[]) =>
  invoke<void>("set_mcp_disabled_ids", { ids });

export const primeMcpRuntime = (projectRoot: string | null) =>
  invoke<McpServerRuntime[]>("prime_mcp_runtime", { projectRoot });

export const startMcpServerCmd = (id: string, projectRoot: string | null) =>
  invoke<McpServerRuntime>("start_mcp_server_cmd", { id, projectRoot });

export const stopMcpServerCmd = (id: string) =>
  invoke<McpServerRuntime>("stop_mcp_server_cmd", { id });

export const restartMcpServerCmd = (id: string) =>
  invoke<McpServerRuntime>("restart_mcp_server_cmd", { id });

export const approveMcpServer = (id: string, fingerprint: string) =>
  invoke<McpServerRuntime>("approve_mcp_server", { id, fingerprint });

export const listMcpToolsForServer = (id: string) =>
  invoke<McpTool[]>("list_mcp_tools_for_server", { id });

export interface HostView {
  id: number;
  server_id: string | null;
  name: string;
  ssh_target: string;
  created_at: string;
  updated_at: string;
  dirty: boolean;
}

export interface HostTestResult {
  ok: boolean;
  message: string;
  needs_install?: boolean;
  uname?: string | null;
}

export interface HostBootstrapResult {
  ok: boolean;
  message: string;
}

export const hostsList = () => invoke<HostView[]>("hosts_list");

export interface HostStatusView {
  host_id: number;
  probed: boolean;
  reachable: boolean;
  last_seen_at: string | null;
  last_error: string | null;
  disk_bytes: number | null;
  remote_control_serving: boolean;
}

export const hostsStatusList = () =>
  invoke<HostStatusView[]>("hosts_status_list");

export const HOSTS_STATUS_CHANGED_EVENT = "hosts-status-changed";

export const workspacesWorktreeSizes = (workspaceIds: string[]) =>
  invoke<Record<string, number | null>>("workspaces_worktree_sizes", {
    workspaceIds,
  });

export const hostsAdd = (name: string, sshTarget: string) =>
  invoke<HostView>("hosts_add", { name, sshTarget });

export const hostsUpdate = (id: number, name: string, sshTarget: string) =>
  invoke<HostView>("hosts_update", { id, name, sshTarget });

export const hostsDelete = (id: number) =>
  invoke<void>("hosts_delete", { id });

export const hostsTestConnection = (id: number) =>
  invoke<HostTestResult>("hosts_test_connection", { id });

export const hostsBootstrapInstall = (id: number, uname: string) =>
  invoke<HostBootstrapResult>("hosts_bootstrap_install", { id, uname });

export const hostsReinstallRemote = (id: number) =>
  invoke<HostBootstrapResult>("hosts_reinstall_remote", { id });

export const getLocalDeviceName = () => invoke<string>("get_local_device_name");

export const hostsSshConfigHosts = () => invoke<string[]>("hosts_ssh_config_hosts");

// ── Automations (scheduled agent runs) ──
//
// An automation is a named prompt + agent + recurrence. `schedule` is a
// complete RFC 5545 iCalendar block (a DTSTART line plus one RRULE
// line). `dirty` flags unpushed changes for a future account-sync.
export interface AutomationView {
  id: number;
  server_id: string | null;
  name: string;
  prompt: string;
  agent: string;
  schedule: string;
  timezone: string;
  host_id: number | null;
  project_path: string | null;
  project_remote: string | null;
  enabled: boolean;
  retention_limit: number;
  last_run_at: string | null;
  next_run_at: string | null;
  last_run_status: string | null;
  created_at: string;
  updated_at: string;
  dirty: boolean;
  trigger_type: AutomationTrigger;
  webhook: AutomationWebhookView | null;
}

export type AutomationTrigger = "schedule" | "webhook";

export interface WebhookSignature {
  header: string;
  encoding: "hex" | "base64";
  prefix: string;
}

export interface AutomationWebhookView {
  id: string;
  signature: WebhookSignature | null;
  secret_ref: string | null;
}

export interface WebhookCredentials {
  webhook_id: string;
  token: string;
}

export interface SecretMeta {
  id: string;
  label: string;
  created_at: string;
}

export interface RepoAccessResult {
  ok: boolean;
  message: string;
}

export interface AutomationRunView {
  id: number;
  automation_id: number;
  status: string;
  scheduled_for: string;
  started_at: string | null;
  finished_at: string | null;
  host_id: number | null;
  workspace_id: string | null;
  branch: string | null;
  pr_url: string | null;
  error: string | null;
  created_at: string;
  trigger_type: AutomationTrigger;
}

export interface AutomationInput {
  name: string;
  prompt: string;
  agent: string;
  schedule: string;
  timezone: string;
  host_id: number | null;
  project_path: string | null;
  project_remote?: string | null;
  retention_limit: number;
  trigger_type?: AutomationTrigger;
}

export const automationsList = () =>
  invoke<AutomationView[]>("automations_list");

export const automationsGet = (id: number) =>
  invoke<AutomationView>("automations_get", { id });

export const automationsCreate = (input: AutomationInput) =>
  invoke<AutomationView>("automations_create", { input });

export const automationsUpdate = (id: number, input: AutomationInput) =>
  invoke<AutomationView>("automations_update", { id, input });

export const automationsSetEnabled = (id: number, enabled: boolean) =>
  invoke<AutomationView>("automations_set_enabled", { id, enabled });

export const automationsDelete = (id: number) =>
  invoke<void>("automations_delete", { id });

export const automationsRuns = (automationId: number, limit?: number) =>
  invoke<AutomationRunView[]>("automations_runs", { automationId, limit });

export const automationsCheckRepoAccess = (
  hostId: number | null,
  projectPath: string | null,
  projectRemote: string | null,
) =>
  invoke<RepoAccessResult>("automations_check_repo_access", {
    hostId,
    projectPath,
    projectRemote,
  });

export const automationsWebhookCredentials = (id: number) =>
  invoke<WebhookCredentials>("automations_webhook_credentials", { id });

export const automationsRotateWebhookToken = (id: number) =>
  invoke<WebhookCredentials>("automations_rotate_webhook_token", { id });

export const automationsSetWebhookSignature = (
  id: number,
  signature: (WebhookSignature & { secret_ref: string }) | null,
) =>
  invoke<AutomationView>("automations_set_webhook_signature", {
    id,
    signature,
  });

export const secretsStore = (label: string, value: string) =>
  invoke<SecretMeta>("secrets_store", { label, value });

export const secretsDelete = (id: string) =>
  invoke<void>("secrets_delete", { id });

export interface WorkspacePushOutcome {
  ok: boolean;
  message: string;
  remote_path: string | null;
  rsync_summary: string | null;
}

export interface WorkspacePullOutcome {
  ok: boolean;
  message: string;
  rsync_summary: string | null;
}

/** Push a workspace to a host. The backend atomically sets the
 *  workspace's host_id only on successful rsync — no need for the
 *  frontend to do an optimistic-set + rollback dance. */
export const workspacePushToHost = (workspaceId: string, hostId: number) =>
  invoke<WorkspacePushOutcome>("workspace_push_to_host", { workspaceId, hostId });

export const workspacePullBack = (workspaceId: string) =>
  invoke<WorkspacePullOutcome>("workspace_pull_back", { workspaceId });

export interface WorkspaceSyncView {
  id: number;
  server_id: string | null;
  workspace_id: string | null;
  title: string;
  host_server_id: string | null;
  project_path: string | null;
  project_remote: string | null;
  git_branch: string | null;
  git_head_sha: string | null;
  project_uid: string | null;
  workspace_kind: string | null;
  default_branch: string | null;
  origin_path: string | null;
  created_at: string;
  updated_at: string;
  dirty: boolean;
}

export const workspacesSyncList = () =>
  invoke<WorkspaceSyncView[]>("workspaces_sync_list");

export const workspacesSyncNow = () =>
  invoke<void>("workspaces_sync_now");

export interface AdoptionPreview {
  can_host_adopt: boolean;
  can_clone_adopt: boolean;
  host_configured: boolean;
  host_label: string | null;
  project_already_cloned_at: string | null;
  suggested_path: string;
  is_path_in_use: boolean;
  already_adopted_workspace_id: string | null;
  same_branch_project_exists_at: string | null;
}

export interface AdoptOutcome {
  workspace_id: string;
  worktree_path: string;
  message: string;
}

export const workspacesAdoptionPreview = (serverId: string) =>
  invoke<AdoptionPreview>("workspaces_adoption_preview", { serverId });

export const workspacesAdoptSynced = (serverId: string) =>
  invoke<AdoptOutcome>("workspaces_adopt_synced", { serverId });

/** Phase-3 clone-fallback adoption: when the sibling-device workspace
 *  has no shared host (`host_server_id` is null), this clones the
 *  `project_remote` git URL and creates a worktree at the branch.
 *
 *  Important: this creates a NEW local workspace with its own fresh
 *  `server_id` — it does NOT link to the original sibling row. Both
 *  devices end up with independent copies that share a git remote.
 *  The user has been warned about uncommitted-work loss via the
 *  dialog before reaching this. */
export const workspacesAdoptViaClone = (serverId: string) =>
  invoke<AdoptOutcome>("workspaces_adopt_via_clone", { serverId });

export interface ProjectAdoptFailure {
  server_id: string;
  title: string;
  error: string;
}

export interface ProjectAdoptOutcome {
  adopted: AdoptOutcome[];
  failures: ProjectAdoptFailure[];
  message: string;
}

export const workspacesAdoptProject = (projectUid: string) =>
  invoke<ProjectAdoptOutcome>("workspaces_adopt_project", { projectUid });

export const workspacesReconcileCopy = (workspaceId: string) =>
  invoke<string>("workspaces_reconcile_copy", { workspaceId });

export interface OpenOnHostOutcome {
  workspace_id: string;
  remote_cwd: string;
  message: string;
}

/** Open a host-backed workspace IN PLACE on its host — no rsync, no local
 *  copy of the files. Creates a local "attach-in-place" workspace whose
 *  terminal runs on the host (over the existing SSH-tunneled daemon) in the
 *  workspace's real on-host directory. Because the host daemon is detached +
 *  persistent, closing the app leaves it running and reopening reattaches.
 *
 *  `syncRowId` is the `WorkspaceSyncView.id` of a host-backed row; the host
 *  must be configured on this device. Idempotent — opening twice
 *  re-activates the existing local view. */
export const workspaceOpenOnHost = (syncRowId: number) =>
  invoke<OpenOnHostOutcome>("workspace_open_on_host", { syncRowId });

export interface CreateWorkspaceOnHostRequest {
  hostId: number;
  /** Local project root that identifies the repo. The device gets its own
   *  checkout from the project's git remote (cloned on first use). `null`
   *  starts in the device's home directory. */
  projectPath: string | null;
  branch: string | null;
  newBranch: boolean;
  baseBranch: string | null;
  initialChat?: InitialChatPane;
  select?: boolean;
}

export const createWorkspaceOnHost = (
  req: CreateWorkspaceOnHostRequest,
): Promise<WorkspaceCreateResult> =>
  invoke<unknown>("create_workspace_on_host", {
    hostId: req.hostId,
    projectPath: req.projectPath,
    branch: req.branch,
    newBranch: req.newBranch,
    baseBranch: req.baseBranch,
    ...(req.initialChat ? { initialChat: req.initialChat } : {}),
    ...(req.select !== undefined ? { select: req.select } : {}),
  }).then(normalizeWorkspaceCreate);

export const webRemoteStatus = () =>
  invoke<WebRemoteStatus>("web_remote_status");

export const webRemoteEnable = () =>
  invoke<WebRemoteStatus>("web_remote_enable");

export const webRemoteDisable = () =>
  invoke<WebRemoteStatus>("web_remote_disable");

/** Update the persisted config. `port` and `bindScope` trigger a
 *  backend-side rebind while running (dropping existing connections, which
 *  can't follow to a new port/interface); `requireApproval` gates whether
 *  new pairings sit pending until approved on the desktop.
 *  `accountModeEnabled` toggles the account sign-in admission path
 *  (`POST /api/pair-account`), and `trustAccountBrowsers` is the "trust
 *  browsers on my account without approval" opt-out — neither rebinds the
 *  listener. `relayModeEnabled` starts/stops the from-anywhere iroh endpoint
 *  and `lanEnabled` starts/stops the LAN listener — each independently of the
 *  other. Omitted fields are left unchanged. */
export const webRemoteSetConfig = (opts: {
  port?: number;
  requireApproval?: boolean;
  bindScope?: WebRemoteBindScope;
  accountModeEnabled?: boolean;
  trustAccountBrowsers?: boolean;
  relayModeEnabled?: boolean;
  lanEnabled?: boolean;
}) =>
  invoke<WebRemoteStatus>("web_remote_set_config", {
    port: opts.port ?? null,
    requireApproval: opts.requireApproval ?? null,
    bindScope: opts.bindScope ?? null,
    accountModeEnabled: opts.accountModeEnabled ?? null,
    trustAccountBrowsers: opts.trustAccountBrowsers ?? null,
    relayModeEnabled: opts.relayModeEnabled ?? null,
    lanEnabled: opts.lanEnabled ?? null,
  });

export const webRemoteRetry = () =>
  invoke<WebRemoteStatus>("web_remote_retry");

export const webRemoteIrohNodeId = () =>
  invoke<string | null>("web_remote_iroh_node_id");

export const webRemoteRegistrationStatus = () =>
  invoke<WebRemoteRegistrationStatus>("web_remote_registration_status");

export const webRemoteCreatePairing = () =>
  invoke<WebRemotePairingInfo>("web_remote_create_pairing");

export const webRemoteListEndpoints = () =>
  invoke<WebRemoteEndpoint[]>("web_remote_list_endpoints");

export const webRemoteListSessions = () =>
  invoke<WebRemoteSessionView[]>("web_remote_list_sessions");

export const webRemoteListBlockedRelayBrowsers = () =>
  invoke<BlockedRelayBrowser[]>("web_remote_list_blocked_relay_browsers");

export const webRemoteRestoreRelayBrowser = (sessionId: string) =>
  invoke<WebRemoteStatus>("web_remote_restore_relay_browser", { sessionId });

export const webRemoteRevokeSession = (sessionId: string) =>
  invoke<WebRemoteStatus>("web_remote_revoke_session", { sessionId });

export const webRemoteApproveSession = (sessionId: string) =>
  invoke<WebRemoteStatus>("web_remote_approve_session", { sessionId });

export const webRemoteRejectSession = (sessionId: string) =>
  invoke<WebRemoteStatus>("web_remote_reject_session", { sessionId });

export const webRemotePublishUpdateAvailable = (
  available: boolean,
  version: string | null,
) =>
  invoke<void>("web_remote_publish_update_available", { available, version });

export const webRemoteRequestUpdate = () =>
  invoke<void>("web_remote_request_update");

/** A Marketplace extension that ships at least one colour theme.
 *  snake_case because that is what the Rust side serializes — the repo's
 *  convention for frontend-facing command payloads (see `tauri/types.ts`). */
export interface MarketplaceTheme {
  extension_id: string;
  display_name: string;
  publisher: string;
  install_count: number;
  version: string;
  vsix_url: string;
}

export interface MarketplaceThemeVariant {
  label: string;
  ui_theme: string;
  scheme: "light" | "dark";
  content: string;
}

export const searchMarketplaceThemes = (query: string) =>
  invoke<MarketplaceTheme[]>("vscode_marketplace_search", { query });

export const fetchMarketplaceThemes = (vsixUrl: string) =>
  invoke<MarketplaceThemeVariant[]>("vscode_marketplace_fetch_themes", {
    vsixUrl,
  });

export type QuestionAction =
  | {
      action: "answer";
      answers: string[];
      submission_id: string;
      retry_unknown?: boolean;
      permission_mode_override?: string | null;
    }
  | { action: "dismiss" | "reopen" | "reconcile" };
export const agentChatAnswerQuestion = (
  threadId: string,
  questionId: string,
  action: QuestionAction,
) =>
  invoke<import("./events").QuestionResolution>("agent_chat_answer_question", {
    threadId,
    questionId,
    action,
  });

export interface FollowUpTaskRow {
  child_thread_id: string;
  parent_thread_id: string;
  tool_call_id: string;
  index: number;
  workspace_id: string;
  parent_workspace_id: string;
  repo_path: string;
  worktree_path: string;
  branch: string;
  base_sha: string;
  provider: string;
  title: string;
  outcome: "running" | "completed" | "failed" | "stopped";
  additions: number | null;
  deletions: number | null;
  commits: number | null;
  uncommitted: number | null;
  merged: boolean;
  created_at_ms: number;
}

export interface FollowUpProvider {
  id: string;
  label: string;
  installed: boolean;
}

export interface FollowUpStarted {
  child_thread_id: string;
  workspace_id: string;
  branch: string;
}

export interface FollowUpMergeResult {
  target_branch: string | null;
  merged: Array<{ child_thread_id: string; title: string; branch: string }>;
  skipped: Array<{ child_thread_id: string; title: string; branch: string; reason: string }>;
  conflict: {
    child_thread_id: string;
    title: string;
    branch: string;
    files: string[];
    message: string | null;
  } | null;
  stopped?: string | null;
}

export const followUpProviders = () => invoke<FollowUpProvider[]>("follow_up_providers");

export const followUpList = (parentThreadId: string) =>
  invoke<FollowUpTaskRow[]>("follow_up_list", { parentThreadId });

export const followUpStart = (input: {
  parentThreadId: string;
  toolCallId: string;
  index: number;
  provider: string;
  model?: string | null;
  effort?: string | null;
}) =>
  invoke<FollowUpStarted>("follow_up_start", {
    parentThreadId: input.parentThreadId,
    toolCallId: input.toolCallId,
    index: input.index,
    provider: input.provider,
    model: input.model ?? null,
    effort: input.effort ?? null,
  });

export const followUpMergeAll = (parentThreadId: string) =>
  invoke<FollowUpMergeResult>("follow_up_merge_all", { parentThreadId });

export const prWatchStart = (
  threadId: string,
  prNumber?: number | null,
  maxAttempts?: number | null,
) =>
  invoke<import("./types").PrWatchStatus>("pr_watch_start", {
    threadId,
    prNumber: prNumber ?? null,
    maxAttempts: maxAttempts ?? null,
  });

export const prWatchStop = (threadId: string) =>
  invoke<boolean>("pr_watch_stop", { threadId });

export const prWatchStatus = (threadId: string) =>
  invoke<import("./types").PrWatchStatus | null>("pr_watch_status", { threadId });

export const agentSecretRequests = (threadId: string) =>
  invoke<import("./types").SecretRequest[]>("agent_secret_requests", { threadId });

export const agentSecretRequestAnswer = (
  requestId: string,
  answer: { type: "save"; secret: string } | { type: "decline" },
) => invoke<void>("agent_secret_request_answer", { requestId, answer });

export const agentChatForkCheck = (
  sourceThreadId: string,
  beforeMessageId: number | null,
  destination?: ChatForkDestination,
) => invoke<void>("agent_chat_fork_check", { sourceThreadId, beforeMessageId, ...destination && { destination } });

export const agentChatForkThread = (
  sourceThreadId: string,
  beforeMessageId: number | null,
  workspaceId: string | null,
  destination?: ChatForkDestination,
) =>
  invoke<ChatForkCreated>("agent_chat_fork_thread", {
    sourceThreadId,
    beforeMessageId,
    workspaceId,
    ...destination && { destination },
  });

export const agentChatForkOrigin = (threadId: string) =>
  invoke<ChatForkOrigin | null>("agent_chat_fork_origin", { threadId });

export type WorktreeStaleReason =
  | { kind: "branch_merged"; base: string }
  | { kind: "pr_merged"; number: number }
  | { kind: "idle"; days: number };

export interface StaleWorktree {
  path: string;
  title: string;
  branch: string | null;
  project: string;
  source: "archived" | "closed";
  reason: WorktreeStaleReason;
  kept_because: string | null;
}

export interface WorktreeCleanupOutcome {
  removed: StaleWorktree[];
  kept: StaleWorktree[];
}

export const worktreeCleanupScan = () =>
  invoke<StaleWorktree[]>("worktree_cleanup_scan");

export const worktreeCleanupRemove = (paths: string[]) =>
  invoke<WorktreeCleanupOutcome>("worktree_cleanup_remove", { paths });

export const worktreeCleanupSetAuto = (enabled: boolean) =>
  invoke<void>("worktree_cleanup_set_auto", { enabled });

export interface ProviderAccountIdentity {
  signed_in: boolean | null;
  email: string | null;
  organization: string | null;
  plan: string | null;
}

export interface ProviderAccount {
  id: string;
  provider: "claude" | "codex";
  label: string | null;
  home: string;
  identity: ProviderAccountIdentity;
  login_command: string;
}

export interface ProviderAccountsState {
  accounts: ProviderAccount[];
  defaults: Record<string, string>;
}

export interface ThreadAccount {
  account_id: string;
  bound: boolean;
}

export interface AccountSwitchOutcome {
  account_id: string;
  carried: boolean;
}

export interface AccountUsage {
  provider: string;
  account_id: string;
  label: string | null;
  tokens: number;
  cost_usd: number;
  session_count: number;
}

export const providerAccountsList = () => invoke<ProviderAccountsState>("provider_accounts_list");

export const providerAccountsRefresh = () => invoke<ProviderAccountsState>("provider_accounts_refresh");

export const providerAccountAdd = (provider: "claude" | "codex", label: string) =>
  invoke<ProviderAccount>("provider_account_add", { provider, label });

export const providerAccountRename = (accountId: string, label: string) =>
  invoke<ProviderAccountsState>("provider_account_rename", { accountId, label });

export const providerAccountRemove = (accountId: string) =>
  invoke<ProviderAccountsState>("provider_account_remove", { accountId });

export const providerAccountSetDefault = (provider: "claude" | "codex", accountId: string | null) =>
  invoke<ProviderAccountsState>("provider_account_set_default", { provider, accountId });

export const providerAccountOpenSignIn = (workspaceId: string, accountId: string) =>
  invoke<void>("provider_account_open_sign_in", { workspaceId, accountId });

export const providerAccountThread = (threadId: string, provider: "claude" | "codex") =>
  invoke<ThreadAccount>("provider_account_thread", { threadId, provider });

export const providerAccountSwitchThread = (threadId: string, accountId: string) =>
  invoke<AccountSwitchOutcome>("provider_account_switch_thread", { threadId, accountId });

export interface QueuedTurnView extends MessageProvenance {
  queued_id: string;
  text: string;
  saved: boolean;
  client_nonce: string;
  images: Array<{ path: string; media_type: string }>;
}

export const agentChatListQueuedTurns = (threadId: string) =>
  invoke<QueuedTurnView[]>("agent_chat_list_queued_turns", { threadId });

export const agentChatEditQueuedTurn = (
  provider: AgentChatProviderKind,
  threadId: string,
  queuedId: string,
  text: string,
) =>
  invoke<boolean>("agent_chat_edit_queued_turn", { provider, threadId, queuedId, text });

export const agentChatMoveQueuedTurn = (
  provider: AgentChatProviderKind,
  threadId: string,
  queuedId: string,
  before: string | null,
) =>
  invoke<boolean>("agent_chat_move_queued_turn", { provider, threadId, queuedId, before });

export const agentChatCancelSavedQueuedTurn = (threadId: string, queuedId: string) =>
  invoke<boolean>("agent_chat_cancel_saved_queued_turn", { threadId, queuedId });

export const agentChatSendSavedQueuedTurn = (
  provider: AgentChatProviderKind,
  threadId: string,
  queuedId: string,
  delivery: "queue" | "steer" | "interrupt",
) =>
  invoke<TurnStartResult>("agent_chat_send_saved_queued_turn", {
    provider,
    threadId,
    queuedId,
    delivery,
  });
export interface ProviderSwitchFrom {
  provider: AgentChatProviderKind;
  utilitySelection: UtilityModelSelection | null;
}

export const agentChatSwitchProvider = (
  paneId: string,
  from: ProviderSwitchFrom,
  provider: AgentChatProviderKind,
  input: AgentChatStartSessionInput,
) => agentChatStartSession(paneId, provider, input, input.thread_id, from);

export interface MessageDeliveryAttention {
  id: string;
  message_id: string;
  state: string;
  reason: string | null;
  display_text: string | null;
  can_retry: boolean;
}
export const agentChatDeliveryAttention = (threadId: string) =>
  invoke<MessageDeliveryAttention[]>("agent_chat_delivery_attention", {threadId});
export const agentChatAcknowledgeDelivery = (threadId: string, deliveryId: string) =>
  invoke<void>("agent_chat_acknowledge_delivery", {threadId, deliveryId});
export const agentChatRetryDelivery = (threadId: string, deliveryId: string) =>
  invoke<void>("agent_chat_retry_delivery", {threadId, deliveryId});
