export type AgentConnectorAccess = "read_only" | "supervised" | "full_access";

export type AgentConnectorPending = {
  id: string;
  clientName: string;
  callbackOrigin: string;
  requestedAt: string;
  expiresAt: string;
  reconnecting: boolean;
} & (
  | { phase: "awaiting_approval"; access: null }
  | { phase: "approved_awaiting_client"; access: AgentConnectorAccess }
  | { phase: "denied"; access: null }
);

export type AgentConnectorClientKind = "oauth" | "token";

export interface AgentConnectorClient {
  id: string;
  grantId: string;
  kind: AgentConnectorClientKind;
  /** OAuth client name or token label: untrusted plain text. */
  clientName: string;
  callbackOrigin: string | null;
  access: AgentConnectorAccess;
  createdAt: string;
  expiresAt: string;
  label: string | null;
  renews: boolean;
}

export interface AgentConnectorStatus {
  enabled: boolean;
  publicOrigin: string | null;
  listenerRunning: boolean;
  port: number;
  bindError: string | null;
  localUrl: string | null;
  mcpUrl: string | null;
  localExecutable: string;
  localCommand: string;
  revokedGrants?: number;
  pending: AgentConnectorPending[];
  clients: AgentConnectorClient[];
}

export interface AgentConnectorIssuedToken {
  token: string;
  clientId: string;
  grantId: string;
  label: string;
  access: AgentConnectorAccess;
  expiresAt: string;
  mcpUrl: string;
  localUrl: string;
  replaced: boolean;
}

export interface FeatureFlags {
  unstable_browser_automation: boolean;
  unstable_indexing: boolean;
  enable_agent_chat: boolean;
  enable_lazy_workspace_creation: boolean;
}

export interface AppearanceSettings {
  theme: string;
  /** Versioned Codemux theme files. The frontend validates their extensible
   * role schema so older clients can retain roles added by newer clients. */
  custom_themes?: unknown[];
  shell_font: string | null;
  typography_mode?: "simple" | "advanced";
  interface_font_family?: string | null;
  interface_font_size?: number;
  conversation_font_family?: string | null;
  conversation_font_size?: number;
  code_font_family?: string | null;
  code_font_size?: number | null;
  terminal_font_family?: string | null;
  terminal_font_size: number;
  show_resource_monitor: boolean;
  backdrop?: AppBackdropChoice;
}

export type AppBackdropChoice = "titan" | "none";

export interface EditorSettings {
  default_ide: string | null;
}

export interface TerminalSyncSettings {
  scrollback_limit: number;
  cursor_style: string;
}

export interface GitSyncSettings {
  default_base_branch: string;
}

export interface SourceControlSyncSettings {
  custom_hosts: Record<string, string>;
  open_pr_links_in_browser?: boolean;
}

export interface ProviderDiagnostic {
  kind: string;
  supported: boolean;
  cli_installed: boolean;
  cli_version: string | null;
  authenticated: boolean;
  account: string | null;
  detail: string | null;
  capabilities: ProviderCapabilities;
}

export interface ProviderCapabilities {
  has_pull_requests: boolean;
  has_checks: boolean;
  has_issues: boolean;
  has_inline_comments: boolean;
  has_review_threads: boolean;
  has_deployments: boolean;
  has_reviews: boolean;
  has_fork_pr_fetch: boolean;
}

export interface ProviderAuthStatus {
  kind: string;
  supported: boolean;
  installed: boolean;
  authenticated: boolean;
  username: string | null;
  operations: ProviderOperations;
  has_remote?: boolean;
}

export interface ProviderOperations {
  list_read: boolean;
  comment: boolean;
  approve: boolean;
  request_changes: boolean;
  line_comments: boolean;
  merge_with_strategies: boolean;
  draft_ready_close_reopen: boolean;
  checks_status: boolean;
  timeline: boolean;
  thread_reply: boolean;
  thread_resolve: boolean;
}

export interface PrThreadComment {
  id: string;
  database_id: number | null;
  author: string;
  body: string;
  created_at: string;
}

export interface PrReviewThread {
  id: string;
  is_resolved: boolean;
  is_outdated: boolean;
  is_resolvable: boolean;
  path: string | null;
  line: number | null;
  side?: "LEFT" | "RIGHT" | null;
  start_line?: number | null;
  start_side?: "LEFT" | "RIGHT" | null;
  comments: PrThreadComment[];
}

export type PrTimelineEventKind =
  | { kind: "opened"; commits: number | null }
  | { kind: "commented"; body: string }
  | {
      kind: "reviewed";
      verdict: string;
      body: string;
      anchor: string | null;
    }
  | { kind: "committed"; sha: string; message: string }
  | { kind: "head_ref_force_pushed"; sha: string | null }
  | { kind: "merged"; sha: string | null }
  | { kind: "closed" }
  | { kind: "reopened" }
  | { kind: "review_requested"; reviewer: string | null }
  | { kind: "renamed"; from: string; to: string }
  | { kind: "other"; label: string };

export type PrTimelineEvent = {
  id: string;
  actor: string | null;
  created_at: string | null;
} & PrTimelineEventKind;

export interface KeyboardSettings {
  shortcuts: Record<string, string>;
}

export interface NotificationSyncSettings {
  sound_enabled: boolean;
  desktop_enabled: boolean;
}

export interface FileTreeSyncSettings {
  show_hidden_files: boolean;
}

export interface SessionRestoreSettings {
  enabled: boolean;
  scrollback_lines: number;
  max_total_mb: number;
}

export interface AgentChatSyncSettings {
  checkpoints_enabled: boolean;
  background_browser_desktop_viewport: boolean;
}

export interface BrowserSyncSettings {
  default_viewport: string | null;
}

export interface SettingsPersistence {
  settings: UserSettings;
  synced: boolean;
}

export interface UserSettings {
  appearance: AppearanceSettings;
  editor: EditorSettings;
  terminal: TerminalSyncSettings;
  git: GitSyncSettings;
  source_control: SourceControlSyncSettings;
  keyboard: KeyboardSettings;
  notifications: NotificationSyncSettings;
  file_tree: FileTreeSyncSettings;
  session_restore: SessionRestoreSettings;
  agent_chat: AgentChatSyncSettings;
  browser: BrowserSyncSettings;
}

export interface ResourceUsageValues {
  cpu: number;
  memory: number;
}

export interface ResourceSessionMetrics {
  session_id: string;
  pane_id: string;
  pid: number;
  title: string | null;
  cpu: number;
  memory: number;
}

export interface ResourceWorkspaceMetrics {
  workspace_id: string;
  project_id: string;
  project_name: string;
  workspace_name: string;
  cpu: number;
  memory: number;
  sessions: ResourceSessionMetrics[];
}

export interface ResourceAppMetrics {
  cpu: number;
  memory: number;
  main: ResourceUsageValues;
  web_view: ResourceUsageValues;
  other: ResourceUsageValues;
}

export interface ResourceHostMetrics {
  total_memory: number;
  free_memory: number;
  used_memory: number;
  memory_usage_percent: number;
  cpu_core_count: number;
  load_average_1m: number;
}

/** `app_data` holds Codemux's SQLite database; `workspace` is the active
 *  workspace's checkout, listed only when it sits on another volume. */
export type ResourceDiskRole = "app_data" | "workspace";

export interface ResourceDiskMetrics {
  role: ResourceDiskRole;
  total_bytes: number;
  available_bytes: number;
}

export interface ResourceMetricsSnapshot {
  app: ResourceAppMetrics;
  workspaces: ResourceWorkspaceMetrics[];
  host: ResourceHostMetrics;
  disks?: ResourceDiskMetrics[];
  total_cpu: number;
  total_memory: number;
  collected_at: number;
}

export interface AuthUser {
  id: string;
  email: string;
  name: string | null;
  image: string | null;
}

export interface AuthResponse {
  user: AuthUser;
  token: string;
  expires_at: string;
}

export type AuthSessionStatus =
  | "local"
  | "pending-verification"
  | "verified"
  | "offline"
  | "degraded"
  | "signed-out";

export interface SessionBootstrap {
  authenticated: boolean;
  user: AuthUser | null;
  settings: UserSettings;
  authMethod: "email" | "github" | null;
  status: AuthSessionStatus;
}

export type SessionRefresh = SessionBootstrap;

export interface AuthStatePayload {
  authenticated: boolean;
  user: AuthUser | null;
  storageError?: string | null;
  pendingVerification?: boolean;
}

export interface TerminalSessionSnapshot {
  session_id: string;
  title: string;
  shell: string | null;
  cwd: string;
  cols: number;
  rows: number;
  state: "starting" | "ready" | "exited" | "failed";
  last_message: string | null;
  exit_code: number | null;
  original_command: string | null;
  adapter_captures: Record<string, string>;
}

export interface TerminalStatusPayload {
  session_id: string;
  restart_token?: string;
  state: "starting" | "migrating" | "ready" | "exited" | "failed";
  message: string | null;
  exit_code: number | null;
}

export interface BrowserSessionSnapshot {
  browser_id: string;
  title: string;
  current_url: string | null;
  history: string[];
  history_index: number;
  is_loading: boolean;
  last_error: string | null;
  agent_session_name?: string | null;
}

export interface AgentBrowserSession {
  session_id: string;
  workspace_id: string;
  cli_session_name: string;
  stream_url: string;
  current_url: string | null;
  is_active: boolean;
  pane_id: string | null;
  browser_id: string | null;
  user_dismissed: boolean;
  right_panel_docked?: boolean;
}

export type PaneStatus =
  | "idle"
  | "working"
  | "permission"
  | "monitoring"
  | "review";
export type ActivePaneStatus = Exclude<PaneStatus, "idle">;

export interface NotificationSnapshot {
  notification_id: string;
  workspace_id: string;
  pane_id: string | null;
  session_id: string | null;
  level: "info" | "attention";
  message: string;
  read: boolean;
  created_at_ms: number;
}

export type MemorySource = "human" | "system";
export type MemoryEntryKind =
  | "pinned_context"
  | "decision"
  | "next_step"
  | "session_summary";

export interface MemoryEntry {
  entry_id: string;
  kind: MemoryEntryKind;
  source: MemorySource;
  content: string;
  tags: string[];
  tool_name: string | null;
  session_label: string | null;
  created_at_ms: number;
}

export interface ProjectMemorySnapshot {
  schema_version: number;
  project_root: string;
  project_name: string;
  project_brief: string | null;
  current_goal: string | null;
  current_focus: string | null;
  constraints: string[];
  pinned_context: MemoryEntry[];
  recent_decisions: MemoryEntry[];
  next_steps: MemoryEntry[];
  session_summaries: MemoryEntry[];
  updated_at_ms: number;
}

export interface ProjectMemoryUpdate {
  project_brief?: string | null;
  current_goal?: string | null;
  current_focus?: string | null;
  constraints?: string[] | null;
}

export interface HandoffPacket {
  project_name: string;
  project_root: string;
  summary: string;
  suggested_prompt: string;
  current_goal: string | null;
  current_focus: string | null;
  constraints: string[];
  pinned_context: string[];
  recent_decisions: string[];
  next_steps: string[];
}

export type FileStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "untracked"
  | "copied"
  | "conflicted";

export interface GitFileStatus {
  path: string;
  status: FileStatus;
  is_staged: boolean;
  is_unstaged: boolean;
  additions: number;
  deletions: number;
  conflict_type: string | null;
}

export interface ConflictFile {
  path: string;
  conflict_type: string;
}

export interface MergeState {
  is_merging: boolean;
  is_rebasing: boolean;
  merge_head: string | null;
  conflicted_files: ConflictFile[];
}

export interface BaseBranchDiff {
  files: GitFileStatus[];
  merge_base_commit: string;
}

export interface FileDiff {
  diff: string;
  truncated: boolean;
}

export interface GitDiffStat {
  staged_additions: number;
  staged_deletions: number;
  unstaged_additions: number;
  unstaged_deletions: number;
}

export interface GitBranchInfo {
  branch: string | null;
  ahead: number;
  behind: number;
  has_upstream: boolean;
}

export interface GitLogEntry {
  hash: string;
  short_hash: string;
  message: string;
  is_pushed: boolean;
  author: string;
  time_ago: string;
}

export interface CommitFileEntry {
  path: string;
  status: string;
}

export interface CommitSummary {
  short_hash: string;
  subject: string;
  body: string;
}

export interface PrDescriptionDraft {
  title: string;
  body: string;
}

export interface EditorInfo {
  id: string;
  name: string;
  command: string;
}

export interface BranchDetail {
  name: string;
  last_commit_unix: number;
  is_local: boolean;
  is_remote: boolean;
  is_head: boolean;
}

export interface WorktreeInfo {
  path: string;
  branch: string | null;
  is_bare: boolean;
}

export interface NewWorkspaceDraft {
  projectDir: string;
  workspaceName: string;
  branchName: string;
  branchAutoFilled: boolean;
  prompt: string;
  attachments: string[];
  linkedIssue: GitHubIssue | null;
  selectedAgentId: string | null;
  modelSelection: ModelSelection;
  baseBranch: string;
  branchMode: "create_new" | "open_existing";
  openExistingBranch: string | null;
}

export interface PendingWorkspace {
  id: string;
  name: string;
  projectPath: string;
  status: "creating" | "failed";
  errorMessage?: string;
  draft?: NewWorkspaceDraft;
}

export interface PullRequestInfo {
  number: number;
  url: string;
  state: string;
  title: string;
  head_branch: string | null;
  base_branch: string | null;
  is_draft: boolean;
  mergeable: string | null;
  additions: number | null;
  deletions: number | null;
  review_decision: string | null;
  checks_passing: boolean | null;
  updated_at: string | null;
  created_at: string | null;
  body: string | null;
  comments: IssueComment[];
  totalComments: number;
  author: string | null;
  head_ref_oid: string | null;
  head_repository_owner: string | null;
  merge_state_status: string | null;
  changed_files: number | null;
  merged_by: string | null;
  merged_at: string | null;
  review_requests: string[];
  latest_reviews: PrReviewSummary[];
}

export interface PrReviewSummary {
  author: string;
  state: string;
}

export interface IncomingPrItem {
  number: number;
  title: string;
  author: string;
  head_branch: string | null;
  is_draft: boolean;
  additions: number | null;
  deletions: number | null;
  review_decision: string | null;
  checks_status: string | null;
  updated_at: string | null;
  url: string;
}

export interface PrOverviewItem {
  number: number;
  title: string;
  author: string;
  head_branch: string | null;
  is_draft: boolean;
  additions: number | null;
  deletions: number | null;
  review_decision: string | null;
  /** The CI rollup reduced host-side to one of `passing` / `failing` /
   *  `pending` / `none` — the raw per-check array never crosses the
   *  boundary. `null` is the fourth answer and the load-bearing one:
   *  *nobody has asked yet*. It is not `"none"`, which is a host that
   *  has answered "this pull request runs no checks", and no surface may
   *  colour a row, count a badge or raise a toast from it. */
  checks: string | null;
  review_requested_from: string[];
  updated_at: string | null;
  url: string;
}

export interface PrOverviewStats {
  number: number;
  checks: string;
  additions: number | null;
  deletions: number | null;
}

/** What is left of the GitHub API budget, and when it refills.
 *
 *  `graphql_*` is the bucket the pull-request listing spends from and the
 *  one the page gates on; `core_*` is the REST bucket the detail reads
 *  use. They are metered separately, which is why both are reported —
 *  reading the wrong one turns "locked out" into "looks fine". */
export interface GhRateLimit {
  graphql_remaining: number;
  graphql_reset: number;
  core_remaining: number;
  core_reset: number;
}

export interface PrsOverview {
  viewer: string | null;
  items: PrOverviewItem[];
  local_only?: boolean;
}

export interface CheckInfo {
  name: string;
  status: string;
  conclusion: string | null;
  elapsed_time: string | null;
  detail_url: string | null;
  started_at: string | null;
  completed_at: string | null;
}

export interface ReviewComment {
  id: number;
  author: string;
  body: string;
  state: string;
  created_at: string;
}

export interface InlineReviewComment {
  id: number;
  author: string;
  body: string;
  path: string;
  line: number | null;
  side?: "LEFT" | "RIGHT" | null;
  created_at: string;
  in_reply_to_id: number | null;
  pull_request_review_id: number | null;
}

export interface PrDraftComment {
  file: string;
  body: string;
  side: "LEFT" | "RIGHT";
  line: number;
  start_line?: number | null;
}

export type IssueState = "Open" | "Closed";

export interface IssueComment {
  author: string;
  body: string;
  createdAt: string;
}

export interface GitHubIssue {
  number: number;
  title: string;
  state: IssueState;
  labels: string[];
  assignees: string[];
  url: string;
  body: string | null;
  comments: IssueComment[];
  totalComments: number;
  updatedAt: string | null;
}

export interface LinkedIssue {
  number: number;
  title: string;
  state: IssueState;
  labels: string[];
}

export interface WorkspacePrRef {
  number: number;
  state: string;
  url: string;
  head_branch?: string | null;
  base_branch?: string | null;
  source?: WorkspacePrSource | null;
  checkout_branch?: string | null;
}

export type WorkspacePrSource = "branch" | "worktree" | "side_branch";

export type GhStatus =
  | { status: "NotInstalled" }
  | { status: "NotAuthenticated" }
  | { status: "Authenticated"; username: string };

export type TabKind = "terminal" | "browser" | "diff" | "editor";

export interface TabSnapshot {
  tab_id: string;
  kind: TabKind;
  title: string;
  surface_id: string | null;
  browser_id: string | null;
  icon: string | null;
}

export type AgentChatProviderKind =
  | "claude"
  | "codex"
  | "cursor"
  | "grok"
  | "antigravity"
  | "hermes"
  | "acp"
  | "opencode";

export interface ModelSelection {
  model: string | null;
  reasoning: string | null;
  context: string | null;
}

export type ProviderHealthStatus = "ready" | "warning" | "error";

export interface ProviderHealthReport {
  provider: AgentChatProviderKind;
  status: ProviderHealthStatus;
  installed: boolean;
  message: string | null;
  version: string | null;
  login_command?: string | null;
  auth_label?: string | null;
}

export type EffortGranularity = "per_session" | "per_turn";

export interface ContextWindowOption {
  value: string;
  label: string;
  is_default: boolean;
  context_window_tokens?: number | null;
}

export interface ServiceTierOption {
  value: string;
  label: string;
  description: string;
}

export interface ChatModelInfo {
  id: string;
  label: string;
  description: string | null;
  effort_levels: string[];
  default_effort: string | null;
  effort_descriptions?: Record<string, string>;
  prompt_injected_effort_levels: string[];
  context_window_options: ContextWindowOption[];
  supports_adaptive_thinking: boolean;
  supports_thinking_toggle: boolean;
  supports_fast_mode: boolean;
  service_tiers?: ServiceTierOption[];
  supports_images: boolean;
  sub_provider: string | null;
  /** Numeric context-window size in tokens for models with no
   *  selectable window options (OpenCode harvests this from the
   *  upstream catalog's `limit.context`). Seed for the context meter's
   *  first paint; the provider's runtime report always wins. Absent/
   *  null = unknown — the meter degrades to a bare token count rather
   *  than guessing. */
  max_context_tokens?: number | null;
  /** True when the model is free-tier on the upstream provider's
   *  configured plan (both input and output token costs are 0).
   *  Drives a "FREE" pill in the picker and a soft sort boost so
   *  free models bubble to the top of their provider's list, after
   *  favorites. Today only OpenCode federated entries can ever set
   *  this — Claude / Codex always emit `false`. */
  is_free: boolean;
}

export interface PermissionModeOption {
  value: string;
  label: string;
  description: string;
  is_default: boolean;
}

export interface ProviderChatCapabilities {
  supports_steering?: boolean;
  models: ChatModelInfo[];
  effort_granularity: EffortGranularity;
  effort_label_map: Record<string, string>;
  permission_modes: PermissionModeOption[];
  default_permission_mode: string | null;
  permission_granularity: EffortGranularity;
}

export type PaneNodeSnapshot =
  | { kind: "terminal"; pane_id: string; session_id: string; title: string }
  | { kind: "browser"; pane_id: string; browser_id: string; title: string }
  | {
      kind: "agent_chat";
      pane_id: string;
      title: string;
      thread_id: string | null;
      provider: AgentChatProviderKind | null;
      cwd: string | null;
    }
  | {
      kind: "split";
      pane_id: string;
      direction: "horizontal" | "vertical";
      child_sizes: number[];
      children: PaneNodeSnapshot[];
    };

export interface SurfaceSnapshot {
  surface_id: string;
  title: string;
  root: PaneNodeSnapshot;
  active_pane_id: string;
}

export type WorkspaceType = "standard" | "home";

export interface WorkspaceSnapshot {
  workspace_id: string;
  title: string;
  workspace_type: WorkspaceType;
  cwd: string;
  /** Whether the workspace directory is inside a git repository. Non-git
   *  folders run in plain-directory mode (no worktrees/diffs/checkpoints)
   *  and the UI offers an explicit "Initialize Git" action. Optional —
   *  older snapshots persisted without it; treat missing as `true`
   *  (optimistic, matching the Rust serde default). */
  is_git?: boolean;
  git_branch: string | null;
  git_ahead: number;
  git_behind: number;
  git_additions: number;
  git_deletions: number;
  git_changed_files: number;
  notification_count: number;
  latest_agent_state: string | null;
  worktree_path: string | null;
  project_root: string | null;
  project_uid?: string | null;
  workspace_kind?: string | null;
  protected?: boolean;
  divergent_copy?: boolean;
  pr_number: number | null;
  pr_state: string | null;
  pr_url: string | null;
  pr_head_branch?: string | null;
  prs?: WorkspacePrRef[];
  base_branch?: string | null;
  provider_kind?: string | null;
  linked_issue: LinkedIssue | null;
  notifications_muted: boolean;
  pinned_at?: number | null;
  parent_workspace_id?: string | null;
  tabs: TabSnapshot[];
  active_tab_id: string;
  active_surface_id: string;
  surfaces: SurfaceSnapshot[];
  host_id?: number | null;
  remote_cwd?: string | null;
  remote_root?: string | null;
  attach_only?: boolean;
  last_active_at?: number | null;
  last_visited_at?: number | null;
}

export interface ArchivedWorkspaceSnapshot {
  archive_id: string;
  workspace_id: string;
  title: string;
  cwd: string;
  worktree_path: string | null;
  project_root: string | null;
  project_uid: string | null;
  workspace_kind: "main" | "worktree" | null;
  git_branch: string | null;
  protected: boolean;
  is_git: boolean;
  archived_at: number;
  pinned_at?: number | null;
  parent_workspace_id?: string | null;
}

export interface PersistenceSchema {
  schema_version: number;
  stores_layout_metadata: boolean;
  stores_terminal_metadata: boolean;
  stores_live_process_state: boolean;
}

export interface CodemuxConfigSnapshot {
  config_version: number;
  default_shell: string | null;
  theme_source: string;
  linux_first: boolean;
  notification_sound_enabled: boolean;
  ai_commit_message_enabled: boolean;
  ai_commit_message_cli: string | null;
  ai_commit_message_model: string | null;
  ai_resolver_enabled: boolean;
  ai_resolver_cli: string | null;
  ai_resolver_model: string | null;
  ai_resolver_strategy: string;
}

export interface PortInfoSnapshot {
  port: number;
  pid: number;
  process_name: string;
  workspace_id: string | null;
  label: string | null;
  source: string | null;
}

export interface AppStateSnapshot {
  schema_version: number;
  snapshot_revision?: number;
  snapshot_instance?: string;
  active_workspace_id: string;
  workspaces: WorkspaceSnapshot[];
  terminal_sessions: TerminalSessionSnapshot[];
  browser_sessions: BrowserSessionSnapshot[];
  agent_browser_sessions: AgentBrowserSession[];
  notifications: NotificationSnapshot[];
  detected_ports: PortInfoSnapshot[];
  pane_statuses: Record<string, PaneStatus>;
  manual_monitors?: Record<string, string | null>;
  archived_workspaces?: ArchivedWorkspaceSnapshot[];
  persistence: PersistenceSchema;
  config: CodemuxConfigSnapshot;
}

export interface NativePerfTimingSummary {
  name: string;
  count: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  max_ms: number;
}

export interface NativePerformanceDiagnostics {
  version: number;
  capacity: number;
  sample_count: number;
  timings: NativePerfTimingSummary[];
}

export interface WorkspaceGitDelta {
  is_git: boolean;
  git_branch: string | null;
  git_ahead: number;
  git_behind: number;
  git_additions: number;
  git_deletions: number;
  git_changed_files: number;
}

export interface ActiveWorkspaceDelta {
  domain: "active_workspace";
  workspace_id: string;
  previous_workspace_id: string | null;
  last_visited_at: number;
  previous_last_visited_at: number | null;
  cleared_review_pane_ids: string[];
}

export type AppStateDelta =
  | { domain: "workspace_git"; workspace_id: string; git: WorkspaceGitDelta }
  | { domain: "detected_ports"; ports: PortInfoSnapshot[] }
  | {
      domain: "pane_status";
      pane_id: string;
      status: PaneStatus | null;
    }
  | ActiveWorkspaceDelta;

export interface RevisionedDelta {
  revision: number;
  instance?: string;
  delta: AppStateDelta;
}

export interface RevisionHeartbeat {
  revision: number;
  instance?: string;
}

export type LaunchMode = "split_pane" | "new_tab";

export type PresetKind = "cli" | "chat_agent";

export interface PresetLaunchConfig {
  agent_command: string;
  model_selection: ModelSelection;
  prompt: string;
}

export interface TerminalPreset {
  id: string;
  name: string;
  description: string | null;
  commands: string[];
  working_directory: string | null;
  launch_mode: LaunchMode;
  icon: string | null;
  pinned: boolean;
  is_builtin: boolean;
  auto_run_on_workspace: boolean;
  auto_run_on_new_tab: boolean;
  kind: PresetKind;
  launch_config?: PresetLaunchConfig | null;
}

export interface PresetStoreSnapshot {
  presets: TerminalPreset[];
  bar_visible: boolean;
  default_preset_id: string | null;
}

export interface WorkspaceConfig {
  setup: string[];
  teardown: string[];
  run: string | null;
  worktree_includes: string[];
}

export interface ProjectScripts {
  setup: string[];
  teardown: string[];
  run: string | null;
  worktree_includes: string[];
}

export interface DetectedSetup {
  id: string;
  label: string;
  command: string;
  enabled: boolean;
}

export interface RunCandidate {
  command: string;
  source: string;
}

export interface ThemeColors {
  accent: string;
  cursor: string;
  foreground: string;
  background: string;
  selection_foreground: string;
  selection_background: string;
  color0: string;
  color1: string;
  color2: string;
  color3: string;
  color4: string;
  color5: string;
  color6: string;
  color7: string;
  color8: string;
  color9: string;
  color10: string;
  color11: string;
  color12: string;
  color13: string;
  color14: string;
  color15: string;
}

export interface SearchResult {
  file_path: string;
  line_number: number;
  line_content: string;
  match_start: number;
  match_end: number;
}

export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number | null;
  is_gitignored: boolean;
}

export interface FileMatch {
  path: string;
  absolute_path: string;
  score: number;
}

export interface OutlineEntry {
  kind: string;
  name: string;
  line: number;
}

export interface FolderMatch {
  path: string;
  absolute_path: string;
  score: number;
  item_count: number;
}

export interface FolderAttachmentInfo {
  absolutePath: string;
  relativePath: string | null;
  tree: string;
  itemCount: number;
  itemCountLowerBound?: boolean;
}

export interface FileAttachmentInfo {
  absolutePath: string;
  relativePath: string | null;
  lineCount: number;
  lineCountLowerBound?: boolean;
  bytes: number;
  language: string | null;
  isText: boolean;
  content: string;
  truncated: boolean;
  outline: OutlineEntry[] | null;
}

export type WebRemoteBindScope = "all" | "tailscale" | "loopback";

export interface WebRemoteSessionView {
  id: string;
  name: string | null;
  user_agent: string | null;
  /** RFC3339 timestamp. */
  created_at: string;
  /** RFC3339 timestamp, or null if it never reconnected. */
  last_seen_at: string | null;
  approved: boolean;
  connected: boolean;
  source?: string;
}

export interface BlockedRelayBrowser {
  id: string;
  name: string | null;
}

export interface WebRemoteStatus {
  enabled: boolean;
  running: boolean;
  lan_enabled?: boolean;
  port: number;
  require_approval: boolean;
  bind_scope?: WebRemoteBindScope;
  active_connections: number;
  connected_sessions: number;
  sessions: WebRemoteSessionView[];
  update_available?: boolean;
  update_version?: string | null;
  account_mode_enabled?: boolean;
  trust_account_browsers?: boolean;
  account_signed_in?: boolean;
  relay_mode_enabled?: boolean;
  /** The device's stable iroh `node_id` (a browser on the hosted origin dials
   *  this), when relay mode has ever been enabled. `null` otherwise. */
  iroh_node_id?: string | null;
  device_registered?: boolean;
  device_id?: string | null;
  bind_error?: string | null;
  relay_running?: boolean;
  registration_error?: string | null;
}

export interface WebRemoteRegistrationStatus {
  registered: boolean;
  device_id?: string | null;
  name?: string | null;
  node_id?: string | null;
  /** RFC3339 timestamp of the last successful registration heartbeat. */
  last_registered_at?: string | null;
  last_error?: string | null;
}

export interface WebRemotePairingInfo {
  url_path: string;
  token: string;
  /** RFC3339 expiry timestamp. */
  expires_at: string;
}

export interface WebRemoteEndpoint {
  kind: string;
  group: string;
  host: string;
  port: number;
  url: string;
  secure: boolean;
  recommended: boolean;
  label: string;
}

export type PrWatchState = "active" | "exhausted" | "ended";

export interface SecretRequest {
  id: string;
  thread_id: string;
  label: string;
  reason: string;
  placeholder: string | null;
  expires_at_ms: number;
}

export interface PrWatchStatus {
  thread_id: string;
  workspace_id: string;
  pr_number: number;
  pr_url: string | null;
  status: PrWatchState;
  max_attempts: number;
  attempts: number;
  comment_streak: number;
  head_sha: string | null;
  last_checked_at_ms: number | null;
  last_wake_at_ms: number | null;
  last_wake_summary: string | null;
  last_error: string | null;
  stop_reason: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export type TurnDiffChange =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "type_changed";

export type TurnDiffPatchOmitted = "binary" | "too_large" | "budget";

export interface TurnDiffFile {
  path: string;
  old_path: string | null;
  change: TurnDiffChange;
  additions: number;
  deletions: number;
  binary: boolean;
  patch: string | null;
  patch_omitted: TurnDiffPatchOmitted | null;
}

export interface AgentChatTurnDiff {
  thread_id: string;
  turn_id: string;
  status: "ready" | "in_progress";
  repo_root: string;
  before_commit: string;
  after_commit: string | null;
  files: TurnDiffFile[];
  files_changed: number;
  additions: number;
  deletions: number;
  truncated: boolean;
}

export interface ChatForkDestination {
  provider: AgentChatProviderKind;
  model: string | null;
}

export interface ChatForkCreated {
  thread_id: string;
  provider: AgentChatProviderKind;
  title: string;
  workspace_id: string;
  cwd: string;
}

export interface ChatForkOrigin {
  source_thread_id: string;
  source_title: string | null;
  source_exists: boolean;
  boundary_message_id: number | null;
  copied_history?: boolean;
}

export interface MobilePushDevice {
  session_id: string;
  relay_url: string;
  device_id: string;
  platform: "ios" | "android";
  label: string | null;
  categories: string;
  created_at_ms: number;
  updated_at_ms: number;
}
