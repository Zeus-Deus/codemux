// ── Outside-assistant MCP connector (sanitized native views only) ──

export type AgentConnectorAccess = "read_only" | "supervised" | "full_access";

export type AgentConnectorPending = {
  id: string;
  clientName: string;
  callbackOrigin: string;
  requestedAt: string;
  expiresAt: string;
  /** A client approved before is asking again (its sign-in lapsed). */
  reconnecting: boolean;
} & (
  | { phase: "awaiting_approval"; access: null }
  | { phase: "approved_awaiting_client"; access: AgentConnectorAccess }
  | { phase: "denied"; access: null }
);

/** `oauth`: an assistant that signed in; `token`: a labelled personal token. */
export type AgentConnectorClientKind = "oauth" | "token";

export interface AgentConnectorClient {
  id: string;
  /** The live grant behind this row; not a credential. Reissuing a token
   *  keeps the client id and changes this. */
  grantId: string;
  kind: AgentConnectorClientKind;
  /** OAuth client name or token label: untrusted plain text. */
  clientName: string;
  /** Null for tokens. */
  callbackOrigin: string | null;
  access: AgentConnectorAccess;
  createdAt: string;
  /** When access lapses. A renewing sign-in lapses only if left unused. */
  expiresAt: string;
  /** The token label; null for OAuth sign-ins. */
  label: string | null;
  /** The sign-in renews itself with a refresh token. */
  renews: boolean;
}

export interface AgentConnectorStatus {
  enabled: boolean;
  publicOrigin: string | null;
  /** The connector's own loopback listener is bound. */
  listenerRunning: boolean;
  /** The bound port, else the configured one. */
  port: number;
  /** Sanitized bind failure while enabled. */
  bindError: string | null;
  /** `http://127.0.0.1:<port>/mcp` while listening: the proxy target. */
  localUrl: string | null;
  /** The address assistants use: the public origin's, else `localUrl`. */
  mcpUrl: string | null;
  /** The durable `codemux` executable (raw, unquoted) for local setup. */
  localExecutable: string;
  /** `<quoted executable> mcp`, kept for JSON consumers. */
  localCommand: string;
  /** Only in `agent_connector_set_config` replies: grants an address change revoked. */
  revokedGrants?: number;
  pending: AgentConnectorPending[];
  clients: AgentConnectorClient[];
}

/** A personal token, returned once by `agent_connector_issue`. */
export interface AgentConnectorIssuedToken {
  /** Shown once; never stored by the UI. */
  token: string;
  clientId: string;
  /** The grant this token belongs to: the client row's `grantId` while it still works. */
  grantId: string;
  label: string;
  access: AgentConnectorAccess;
  expiresAt: string;
  mcpUrl: string;
  localUrl: string;
  /** An earlier token for the same label stopped working. */
  replaced: boolean;
}

// ── Feature flags ──

export interface FeatureFlags {
  unstable_browser_automation: boolean;
  unstable_indexing: boolean;
  enable_agent_chat: boolean;
  enable_lazy_workspace_creation: boolean;
}

// ── Synced Settings ──

export interface AppearanceSettings {
  theme: string;
  /** Versioned Codemux theme files. The frontend validates their extensible
   * role schema so older clients can retain roles added by newer clients. */
  custom_themes?: unknown[];
  /** Legacy terminal-family preference retained for old synced blobs. New
   * clients write `terminal_font_family`; resolution still honors this when
   * that field is absent. */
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
  /** Engraved backdrop behind the workspace. Absent from settings written
   *  before it existed, which read as the default. */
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

/** Mirrors src-tauri/src/settings_sync.rs:SourceControlSettings.
 *  `custom_hosts` maps a bare hostname to a hosting product
 *  (`{"git.acme.internal": "gitlab"}`) for self-hosted instances whose
 *  domain gives nothing away. It is the highest-priority input to
 *  backend provider detection. Edited in Settings → Source Control. */
export interface SourceControlSyncSettings {
  custom_hosts: Record<string, string>;
  /** Opt out of routing host pull-request links to the Pull Requests
   *  page. Absent on payloads written before the setting existed, which
   *  is why every reader defaults it to `false`. */
  open_pr_links_in_browser?: boolean;
}

/** One hosting product's readiness, from `discover_source_control`.
 *  Mirrors src-tauri/src/commands/source_control.rs:ProviderDiagnostic.
 *
 *  Probe results only — the product name, CLI name, login command and
 *  install URL come from the presentation map in
 *  `src/lib/source-control.ts` so copy has one source of truth. */
export interface ProviderDiagnostic {
  /** Wire form of the backend's ProviderKind: "github", "gitlab", … */
  kind: string;
  /** False for products Codemux has no adapter for; those rows render
   *  dimmed and are never probed. */
  supported: boolean;
  cli_installed: boolean;
  /** First line of `<cli> --version`, or null when missing/timed out. */
  cli_version: string | null;
  authenticated: boolean;
  /** Account the CLI reports, when it names one. Never a token. */
  account: string | null;
  /** One sanitized sentence explaining a non-ready state. */
  detail: string | null;
  /** What the adapter serves. Declared by the backend adapter so the UI
   *  does not restate it. All-false on an unsupported row. */
  capabilities: ProviderCapabilities;
}

/** Mirrors src-tauri/src/git_provider/provider.rs:Capabilities. */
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

/** Host-scoped readiness for one checkout.
 *  Mirrors src-tauri/src/commands/source_control.rs:ProviderAuthStatus.
 *
 *  Unlike `ProviderDiagnostic`, this is scoped to a repository: it
 *  answers "can Codemux act on *this* checkout right now", which for a
 *  self-hosted instance is a different question from whether the CLI is
 *  logged in to some other instance. */
export interface ProviderAuthStatus {
  /** Wire form of the detected ProviderKind; "unknown" when nothing
   *  classified, which is an answer rather than an error. */
  kind: string;
  /** Does Codemux ship an adapter for this checkout's product? */
  supported: boolean;
  installed: boolean;
  authenticated: boolean;
  /** Account the CLI reports, when it names one. Never a token. */
  username: string | null;
  /** What may be *done* here, per operation — see `ProviderOperations`. */
  operations: ProviderOperations;
  /** `false` only when git answered that this checkout has no remote.
   *  Absent is treated as having one. */
  has_remote?: boolean;
}

/** Mirrors src-tauri/src/git_provider/provider.rs:OperationCapabilities.
 *
 *  The gate every review control renders from. Distinct from
 *  `ProviderCapabilities`, which describes what a host *has* (an issue
 *  tracker, inline comments as a concept); this describes what this build
 *  of Codemux can actually perform against it. Only the second one may
 *  draw a button.
 *
 *  All-false is the correct answer for an unverified host, not a
 *  degraded one: the backend refuses undeclared operations, so a host
 *  that declares nothing is read-only by construction. Never widen these
 *  from a hostname on the frontend — the declaration has one home, and it
 *  is the adapter. */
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
  /** Post a reply into an existing review thread. */
  thread_reply: boolean;
  /** Flip a review thread's resolved state, both ways. */
  thread_resolve: boolean;
}

/** Mirrors src-tauri/src/github.rs:PrThreadComment. */
export interface PrThreadComment {
  /** Host-stable id — GitHub's node id, GitLab's note number as text. */
  id: string;
  /** The same comment's REST id, when the host has one. The join key the
   *  flat inline-comment list is deduped against, and the resource
   *  GitHub's reply endpoint addresses. */
  database_id: number | null;
  author: string;
  body: string;
  created_at: string;
}

/** Mirrors src-tauri/src/github.rs:PrReviewThread.
 *
 *  The unit a reviewer actually works in: a conversation with a place in
 *  the diff and a state. The flat `InlineReviewComment` list cannot say
 *  whether anything is still open, which is why this exists alongside it
 *  rather than instead of it. */
export interface PrReviewThread {
  id: string;
  is_resolved: boolean;
  /** The lines this was written against left the diff. Labelled, never
   *  hidden — an outdated objection is still an objection. */
  is_outdated: boolean;
  /** Whether this host can resolve *this* thread. Per-thread because on
   *  GitLab it genuinely is: a plain comment has no resolution state. */
  is_resolvable: boolean;
  path: string | null;
  line: number | null;
  /** Which column `line` counts in. Absent from older payloads, where
   *  RIGHT (the new file) is the safe reading. */
  side?: "LEFT" | "RIGHT" | null;
  /** First line of a multi-line thread. */
  start_line?: number | null;
  /** Which column `start_line` counts in; GitHub lets a range start on
   *  the other side from where it ends. Absent ⇒ the same as `side`. */
  start_side?: "LEFT" | "RIGHT" | null;
  comments: PrThreadComment[];
}

// ── PR timeline ──
//
// Mirrors src-tauri/src/github.rs:PrTimelineEvent. The `kind` tag is
// flattened onto the event, so this is a discriminated union and every
// `switch` over it is exhaustive — except for `other`, which exists
// precisely so a host event this build has never seen still renders as a
// one-liner instead of vanishing or throwing.

export type PrTimelineEventKind =
  | { kind: "opened"; commits: number | null }
  | { kind: "commented"; body: string }
  | {
      kind: "reviewed";
      /** APPROVED / CHANGES_REQUESTED / COMMENTED. */
      verdict: string;
      body: string;
      /** `path:line` of the review's first inline note, when known. */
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
  /** Stable within a payload — the React key. */
  id: string;
  actor: string | null;
  /** ISO-8601, or null for an event the host dated. */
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

/** Mirrors src-tauri/src/settings_sync.rs:AgentChatSettings.
 *  `checkpoints_enabled` opts into true per-turn revert checkpoints for
 *  providers with native conversation rollback — default OFF.
 *  `background_browser_desktop_viewport` pins the GUI-mode background
 *  browser's peek popover (`BrowserPeekOverlay.tsx`) to a real desktop
 *  viewport (1280×800) instead of shrinking to the popover's pixel
 *  size — default ON. */
export interface AgentChatSyncSettings {
  checkpoints_enabled: boolean;
  background_browser_desktop_viewport: boolean;
}

/** Mirrors src-tauri/src/settings_sync.rs:BrowserSettings.
 *  `default_viewport` is the preferred starting viewport for
 *  agent-browser sessions — a `"WxH"` string like `"2560x1440"` (or a
 *  preset name) applied to freshly launched daemons and used as the
 *  `viewport reset` target, so agent screenshots match the user's own
 *  screen proportions. `null` (default) keeps the built-in 1280×800
 *  baseline. */
export interface BrowserSyncSettings {
  default_viewport: string | null;
}

/** The backend reports whether this snapshot reached the account. */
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

// ── Resource Monitor ──
// Mirrors src-tauri/src/resource_metrics.rs. `cpu` is a percentage where
// 100 == one core fully busy (it can exceed 100 across cores). `memory`
// values are resident bytes.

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
  /** Free space per watched volume. Absent from older backends. */
  disks?: ResourceDiskMetrics[];
  total_cpu: number;
  total_memory: number;
  collected_at: number;
}

// ── Auth ──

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
  /** A rejected account is inactive while durable local cleanup retries. */
  storageError?: string | null;
  /** The OAuth callback saved a token whose account verification is pending. */
  pendingVerification?: boolean;
}

// ── Terminal ──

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
  /** Opaque identity used to restart only the observed shell. */
  restart_token?: string;
  // "migrating" is a transient cloud-push / pull-back state — shown as a
  // "Switching to <host>…" overlay between the old PTY dying and the
  // replacement session's first output. It only ever rides this event;
  // the persisted session snapshot collapses it to "starting".
  state: "starting" | "migrating" | "ready" | "exited" | "failed";
  message: string | null;
  exit_code: number | null;
}

// ── Browser ──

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
  /** The session is hosted by the right-panel deck's `browser` pane rather
   *  than by a pane-tree node. Mutually exclusive with `pane_id`; together
   *  they mean "the user can already see this browser", which is what the
   *  background chip / peek overlay and the backend's auto-pane gate test.
   *  Optional because older persisted snapshots predate the field. */
  right_panel_docked?: boolean;
}

// ── Pane Status ──

/** Mirror of `state_impl.rs::PaneStatus`. Priority ladder (see
 *  `src/lib/pane-status.ts`): permission > working > monitoring > review > idle.
 *
 *  `monitoring` is the calm one — the agent finished its deliverable but is
 *  still watching something in the background (a CI run, a tailed process, a
 *  PR poll). Nothing that renders it animates. */
export type PaneStatus =
  | "idle"
  | "working"
  | "permission"
  | "monitoring"
  | "review";
export type ActivePaneStatus = Exclude<PaneStatus, "idle">;

// ── Notifications ──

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

// ── Memory ──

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

// ── Workspace & Layout ──

export type LayoutPreset = "single" | "pair" | "quad" | "six" | "shell_browser";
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

export interface ConflictCheckResult {
  has_conflicts: boolean;
  conflicting_files: ConflictFile[];
  target_branch: string;
}

export interface MergeIntoBaseResult {
  status: string;  // "merged", "conflicts", "already_up_to_date"
  temp_branch: string | null;
  source_branch: string;
  conflicted_files: ConflictFile[];
  /** A relative recovery path starts at the directory printed by `git rev-parse --git-common-dir`. */
  recovery_dir: string | null;
}

export interface BaseBranchDiff {
  files: GitFileStatus[];
  merge_base_commit: string;
}

/** One file's diff. `truncated` means the diff was too large to send whole:
 *  `diff` holds its first lines. */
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

/** One commit ahead of the base branch. `body` is `""` when the commit
 *  had only a subject line. */
export interface CommitSummary {
  short_hash: string;
  subject: string;
  body: string;
}

/** Mirrors src-tauri/src/ai.rs:PrDescriptionDraft. */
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
  /** True for the local branch checked out at the project path this list
   *  came from. Detached HEAD leaves every entry false. */
  is_head: boolean;
}

export interface WorktreeInfo {
  path: string;
  branch: string | null;
  is_bare: boolean;
}

/** Everything the user typed into the New Workspace dialog. Kept on the
 *  pending row so a failed create can reopen the dialog with the prompt,
 *  attachments and linked issue intact instead of losing them. */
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
  /** Present when the row came from the New Workspace dialog. A failed
   *  row with a draft stays until the user retries or dismisses it. */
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
  /** When it was opened — for the timeline's synthesized "opened" row.
   *  The commit count beside it is derived from the timeline's own
   *  commit events rather than fetched, since `commits` is an array and
   *  the detail query polls every 2.5s. */
  created_at: string | null;
  /** Stage 5 — populated by `get_github_pr_by_path` only. List paths
   *  leave it null so list queries stay cheap. Body is truncated at
   *  50 KB on a char boundary, mirroring the issue path. */
  body: string | null;
  /** First 20 conversation comments. Empty for list rows. */
  comments: IssueComment[];
  /** Total conversation count — equals `comments.length` when under
   *  the cap, exceeds it when truncated. */
  totalComments: number;
  /** PR author login. Null when gh JSON didn't carry the field
   *  (e.g. ghost users / list rows that didn't request author). */
  author: string | null;
  /** Head commit SHA. Association is branch-based, not SHA-based — this
   *  is metadata, and the panel watches it across polls to notice a
   *  force-push. */
  head_ref_oid: string | null;
  /** Owner of the repository holding the head branch (the fork owner on
   *  a cross-repository PR). */
  head_repository_owner: string | null;
  /** gh `mergeStateStatus` — CLEAN / BLOCKED / DIRTY / BEHIND /
   *  UNSTABLE / HAS_HOOKS / UNKNOWN. `mergeable` alone can't tell a
   *  conflict from a still-running required check, and the action bar
   *  has to name the blocking reason in words. */
  merge_state_status: string | null;
  /** File count for the header meta row. */
  changed_files: number | null;
  /** Login that merged it — the merged-elsewhere notice names a
   *  person, not an event. */
  merged_by: string | null;
  merged_at: string | null;
  /** Logins with a review requested but not yet given. */
  review_requests: string[];
  /** One entry per reviewer who has submitted a verdict. */
  latest_reviews: PrReviewSummary[];
}

/** A reviewer's most recent verdict. */
export interface PrReviewSummary {
  author: string;
  /** APPROVED / CHANGES_REQUESTED / COMMENTED / PENDING / DISMISSED. */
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

/** One row of the Pull Requests page — the half the host serves fast. */
export interface PrOverviewItem {
  number: number;
  title: string;
  author: string;
  head_branch: string | null;
  is_draft: boolean;
  /** Filled by the stats call on hosts that charge for a diff stat. */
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
  /** Logins this pull request is waiting on. */
  review_requested_from: string[];
  updated_at: string | null;
  url: string;
}

/** The expensive half of a row, keyed by number so the page can merge it
 *  into a list it has already painted. */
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
  /** Unix seconds. Zero means the host did not say. */
  graphql_reset: number;
  core_remaining: number;
  core_reset: number;
}

/** One repository root's open pull requests, plus who is asking — the
 *  grouping is meaningless without the viewer. */
export interface PrsOverview {
  viewer: string | null;
  items: PrOverviewItem[];
  /** The checkout has no remote, so there was nothing to list. */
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
  /** Which column `line` counts in: LEFT for a comment on a deleted
   *  line. Absent ⇒ RIGHT, the new file. */
  side?: "LEFT" | "RIGHT" | null;
  created_at: string;
  in_reply_to_id: number | null;
  pull_request_review_id: number | null;
}

/**
 * One line note on its way to the host.
 *
 * `line` + `side` rather than the legacy `position` offset: position is
 * an index into one exact patch, so a note written a moment before a
 * push lands on an unrelated line. These are content coordinates and the
 * host re-resolves them itself.
 */
export interface PrDraftComment {
  /** The file the note is on. Named `file` so it can't be confused with
   *  the repo `path` every command takes. */
  file: string;
  body: string;
  /** `LEFT` is a deleted line; `RIGHT` is added or context. */
  side: "LEFT" | "RIGHT";
  /** Last line of the selection. */
  line: number;
  /** First line of a multi-line selection; omitted for a single line. */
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
  /** Stage 4 — populated by the detail fetch only. List queries return
   *  an empty array. Capped at 20 by the backend. */
  comments: IssueComment[];
  /** Total comment count (may exceed `comments.length` when the
   *  backend truncated the visible slice). */
  totalComments: number;
  /** ISO8601 last-update timestamp. Used to sort the issue popup by
   *  recency. Null when `gh` didn't include the field. */
  updatedAt: string | null;
}

export interface LinkedIssue {
  number: number;
  title: string;
  state: IssueState;
  labels: string[];
}

/** One pull request a workspace owns.
 *
 *  A workspace produces a set of PRs, not one — an agent given a multi-part
 *  plan routinely lands a branch and a PR per concern. See `lib/workspace-prs`
 *  for the helpers that read this set. */
export interface WorkspacePrRef {
  number: number;
  /** Display state, already collapsed by the backend so `DRAFT` is a state
   *  here rather than a separate flag. */
  state: string;
  url: string;
  head_branch?: string | null;
  /** The branch this PR merges into. A PR whose base is another PR's head in
   *  the same set is stacked on it. */
  base_branch?: string | null;
  /** How the backend attributed this PR to the workspace:
   *  - `branch` — the checked-out branch's own PR;
   *  - `worktree` — a branch reachable from this worktree's HEAD and not yet
   *    upstream, i.e. this checkout's own work (typically a stack layer);
   *  - `side_branch` — the recently-checked-out fallback, a badge only.
   *  Absent on state persisted before the field existed. */
  source?: WorkspacePrSource | null;
  /** Checkout whose HEAD established worktree ownership. */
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

/** Launch-time model / reasoning / context choice for a CLI agent
 *  preset. Every field is optional — `null` means "use the agent's own
 *  default" and emits no flag. `context` is Claude-only (`"1m"` opts
 *  into the 1M window). Mirrors the Rust `agent_capability::ModelSelection`
 *  consumed by `apply_preset` / `create_worktree_workspace`. */
export interface ModelSelection {
  model: string | null;
  reasoning: string | null;
  context: string | null;
}

/** Step 12 Stage 1 — driver-equals-instance shim (`"claude"` /
 *  `"codex"` / `"opencode"`). v2 lifts this to a richer
 *  `(driver, instance)` map; today it round-trips with
 *  `AgentChatProviderKind` so any payload carrying either field
 *  decodes interchangeably. */
export type ProviderInstanceId = AgentChatProviderKind;

/** Step 12 Stage 1 — diagnostic snapshot returned by
 *  `opencode_check_availability`. Mirrors the Rust struct in
 *  `src-tauri/src/agent_provider/opencode/discovery.rs` field for
 *  field. The picker surface in later stages reads this verbatim;
 *  Stage 1 only wires the wrapper so consumers can land without
 *  schema churn when the live integration ships. */
export interface OpenCodeAvailability {
  installed: boolean;
  binary_path: string | null;
  version: string | null;
  server_running: boolean;
  server_url: string | null;
}

/** Step 12 Stage 2 — one model entry as returned by
 *  `opencode_list_models`. Mirrors the Rust `OpenCodeModel`
 *  struct in `src-tauri/src/agent_provider/opencode/client.rs`
 *  and is itself a flattened view over OpenCode's `/provider`
 *  envelope (the wire-format `Model` carries far more — cost,
 *  capabilities, release date — that Codemux does not need
 *  yet). Stage 3 maps each entry into `ChatModelInfo`. */
export interface OpenCodeModel {
  id: string;
  name: string;
  description: string | null;
  variants: string[];
  context_window: number | null;
}

/** Step 12 Stage 2 — one provider entry from
 *  `opencode_list_models`. Each entry is a flattened view over
 *  one `Provider` block from the `GET /provider` response, with
 *  `connected` derived from the top-level `connected: string[]`
 *  array. The picker rebuild (Stage 4) treats this list as the
 *  source of truth for the OpenCode model menu. */
export interface OpenCodeProviderEntry {
  id: string;
  name: string;
  connected: boolean;
  models: Record<string, OpenCodeModel>;
}

/** Probe-backed health snapshot for one chat provider's local runtime,
 *  as returned by `agent_chat_provider_health`. Mirrors the Rust
 *  `ProviderHealthReport` in `src-tauri/src/agent_provider/health.rs`
 *  field for field. `message` is `null` exactly when `status` is
 *  `"ready"`. */
export type ProviderHealthStatus = "ready" | "warning" | "error";

export interface ProviderHealthReport {
  provider: AgentChatProviderKind;
  status: ProviderHealthStatus;
  installed: boolean;
  message: string | null;
  version: string | null;
  /** Set only when the CLI is installed but signed out: the command that
   *  signs it in. Optional because older backends omit it. */
  login_command?: string | null;
  /** How the CLI reaches its model when known, e.g. "Claude Max" or
   *  "Custom endpoint · gateway.example.com". Optional because older
   *  backends omit it. */
  auth_label?: string | null;
}

// ── Chat-side provider capabilities ───────────────────────────────────

export type EffortGranularity = "per_session" | "per_turn";

export interface ContextWindowOption {
  value: string;
  label: string;
  is_default: boolean;
  /** Numeric window size in tokens for this option (e.g. 200_000 for
   *  `"200k"`, 1_000_000 for `"1m"`). Seed value for the context meter's
   *  first paint only — the provider's own runtime report always wins.
   *  Optional: absent/null on older payloads or when unknown. */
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
  /** Per-effort human descriptions reported by the provider's own model
   *  catalog, keyed by effort level. Rendered as each effort row's
   *  second line in the reasoning picker, winning over the built-in
   *  fallback text. Absent/empty when the provider ships no blurbs
   *  (Claude, OpenCode) — optional so older payloads still decode. */
  effort_descriptions?: Record<string, string>;
  prompt_injected_effort_levels: string[];
  context_window_options: ContextWindowOption[];
  supports_adaptive_thinking: boolean;
  supports_thinking_toggle: boolean;
  supports_fast_mode: boolean;
  /** Provider-advertised tiers; missing on older capability payloads. */
  service_tiers?: ServiceTierOption[];
  /** Step 8 Stage 6 — true when the model accepts image attachments.
   *  Drives the `+ → Image…` enable state and whether the composer's
   *  paste/drop handlers stage attachments at all. */
  supports_images: boolean;
  /** Step 12 Stage 3 — for federated providers (OpenCode), the
   *  upstream provider id this model belongs to (e.g. `"openai"`,
   *  `"anthropic"`, `"openrouter"`). `null` for direct providers
   *  (Claude, Codex) where the driver IS the provider. Drives the
   *  picker's grouping rail and the secondary label rendered below
   *  the model name. */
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
  /** Deterministic project identity (UUIDv5 of canonical remote or
   *  project root); stamped at create. Optional — older snapshots
   *  persisted without it. */
  project_uid?: string | null;
  /** "main" (repo root checkout) | "worktree". Optional for the same
   *  reason. */
  workspace_kind?: string | null;
  /** True when this is the repo's protected default-branch root
   *  checkout — the overview must not let it be deleted like a
   *  disposable worktree. Divergence-safe: a full copy living under
   *  ~/.codemux/worktrees/ is NOT protected. Defaults to false on
   *  older snapshots. */
  protected?: boolean;
  /** True when this checkout is a legacy divergent full copy of a repo
   *  (its own object store) sitting in the worktrees tree — not linked
   *  to the real repo's history. The overview warns so the user can
   *  re-pull cleanly. Defaults to false. */
  divergent_copy?: boolean;
  pr_number: number | null;
  pr_state: string | null;
  pr_url: string | null;
  /** Head branch of the associated PR, as GitHub reports it.
   *
   *  Usually equal to `git_branch`. It differs when the badge came from the
   *  backend's side-branch fallback — a PR opened from a branch this worktree
   *  checked out recently and then left. The badge is worth showing either
   *  way; the *inferences* drawn from a PR are not, so auto-settle requires
   *  this to match the checked-out branch (see `isPrOnCurrentBranch`).
   *
   *  Optional because older persisted snapshots have no such field; `null` /
   *  absent is read as the pre-field case and settles as before. */
  pr_head_branch?: string | null;
  /** Every PR this workspace owns, primary first.
   *
   *  The `pr_*` scalars above are this list's head. An empty or absent list
   *  means "no PRs found" — or, for a snapshot persisted before the field
   *  existed, "read the scalars instead"; `workspacePrs()` handles both. */
  prs?: WorkspacePrRef[];
  /** Branch this worktree was created from. `null` / absent for checkouts
   *  of an existing branch and for workspaces created before the field. */
  base_branch?: string | null;
  /** Which hosting product this checkout's remotes point at — `"github"`,
   *  `"gitlab"`, `"bitbucket"`, `"azure_devops"`. `null` when there is no
   *  remote or the host isn't recognised.
   *
   *  Re-derived by the backend pollers alongside the PR pill, never
   *  synced. Optional for older snapshots; absent means GitHub wording
   *  for back-compat (see src/lib/source-control.ts). */
  provider_kind?: string | null;
  linked_issue: LinkedIssue | null;
  /** When true, agent-completion desktop notifications for this workspace's
   *  panes are suppressed. Status pills (spinner/dots) are unaffected. */
  notifications_muted: boolean;
  /** Ms epoch when this workspace was pinned to the top of the workspace
   *  inbox. Pinning overrides settled/snoozed presentation without deleting
   *  that underlying lifecycle state. Optional for older snapshots. */
  pinned_at?: number | null;
  /** Follow-up child: the workspace whose chat started it. Set by the
   *  backend; null for ordinary workspaces. */
  parent_workspace_id?: string | null;
  tabs: TabSnapshot[];
  active_tab_id: string;
  active_surface_id: string;
  surfaces: SurfaceSnapshot[];
  /** Cloud-push (step 2b+): which host this workspace runs on. `null`
   *  means local. Refers to the local `hosts` table id. Optional in
   *  the TS type because older snapshots persisted without the field
   *  and the Rust side falls back to `None` via serde default. */
  host_id?: number | null;
  /** The workspace's real working directory ON ITS HOST. Set for
   *  "open on host" / attach-in-place workspaces (terminals spawn here
   *  on the remote). `null`/undefined for local + pushed workspaces. */
  remote_cwd?: string | null;
  /** The project's checkout ON ITS HOST for an attach-in-place
   *  workspace. A thread started on a device keeps this computer's path in
   *  `project_root` for sidebar grouping. `null`/undefined elsewhere. */
  remote_root?: string | null;
  /** True when this workspace is operated in place on its host with no
   *  local copy of the files (`cwd` is a host path). The UI shows a
   *  host badge and offers only "Close (detach)" — never delete/push.
   *  Defaults to false on older snapshots. */
  attach_only?: boolean;
  /** Ms epoch of the last time an agent genuinely did something in this
   *  workspace — stamped by the backend whenever one of its panes goes
   *  non-idle (working / permission / review), and at create time. This
   *  is the timestamp the idle sweep must measure against: it is
   *  persisted, so it survives reinstalls instead of restarting the
   *  clock. `null` means "unknown" (nothing on disk could date the
   *  checkout) and must never be treated as "idle since forever".
   *  Optional in TS because older snapshots persisted without it. */
  last_active_at?: number | null;
  /** Ms epoch of the last time the user had this workspace focused.
   *  Deliberately separate from `last_active_at` — a glance is not agent
   *  work, so it must not keep dead work out of the idle sweep.
   *  Optional for the same backward-compat reason. */
  last_visited_at?: number | null;
}

/** A workspace that was archived out of the sidebar. The entry records
 *  everything needed to restore the workspace later (or delete its
 *  worktree/branch for good); the files, branch, and worktree on disk
 *  are untouched by the archive action itself. */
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
  /** True for the repo's protected default-branch root checkout — its
   *  files can never be deleted through the archive, only the entry
   *  itself can be removed. */
  protected: boolean;
  is_git: boolean;
  /** Unix seconds when the workspace was archived. */
  archived_at: number;
  /** Preserve the live workspace's pin across archive/restore. */
  pinned_at?: number | null;
  /** `WorkspaceSnapshot.parent_workspace_id`, restored with the workspace. */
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

export interface ResolverBranchInfo {
  temp_branch: string;
  original_branch: string;
  target_branch: string;
  conflicting_files: ConflictFile[];
}

export interface PortInfoSnapshot {
  port: number;
  pid: number;
  process_name: string;
  workspace_id: string | null;
  label: string | null;
  /** Discovery source: `null` for the OS scan, `"docker"` for a published
   *  container port. Drives the dedicated "Docker" group in the ports UI. */
  source: string | null;
}

export interface AppStateSnapshot {
  schema_version: number;
  /** Monotonic per-emit counter stamped by the backend. Strictly increasing
   *  across emitted snapshots, so a snapshot whose revision is not above the
   *  last applied one is stale and dropped (`app-store.ts`). Optional: state
   *  restored from disk and older backends carry no revision, which reads as
   *  0 — "unrevisioned, always apply". */
  snapshot_revision?: number;
  /** The backend process that stamped `snapshot_revision`. The counter is
   *  process-lifetime and restarts at 0, so a revision is only comparable
   *  against another from the SAME instance — a token change means "the
   *  counter restarted", not "this message is stale". Absent/empty on a
   *  restored layout, a mock, or an older backend (all of which carry
   *  revision 0 and are applied unconditionally). */
  snapshot_instance?: string;
  active_workspace_id: string;
  workspaces: WorkspaceSnapshot[];
  terminal_sessions: TerminalSessionSnapshot[];
  browser_sessions: BrowserSessionSnapshot[];
  agent_browser_sessions: AgentBrowserSession[];
  notifications: NotificationSnapshot[];
  detected_ports: PortInfoSnapshot[];
  pane_statuses: Record<string, PaneStatus>;
  /** Panes an agent flagged via `codemux monitor start`, mapped to the
   *  optional reason it gave. The backend has already folded these into
   *  `pane_statuses` as `monitoring`, so this map exists only so a surface
   *  can show the *reason* (the docked monitoring bar's title). Runtime-only
   *  and never persisted; optional because older snapshots lack it. */
  manual_monitors?: Record<string, string | null>;
  /** Archived (hidden-but-restorable) workspaces. Optional — older
   *  snapshots persisted without the field; treat missing as `[]`. */
  archived_workspaces?: ArchivedWorkspaceSnapshot[];
  persistence: PersistenceSchema;
  config: CodemuxConfigSnapshot;
}

/** Sanitized bounded timing summaries from the native process. */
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

// ── Domain deltas ──
//
// Mirror of `AppStateDelta` / `RevisionedDelta` in
// src-tauri/src/state/state_impl.rs. High-frequency metadata refreshes AND
// workspace activation ship one of these on `app-state-delta` instead of a
// full `AppStateSnapshot`; the snapshot stays the boot / resync vehicle and
// the carrier for structural mutations (create / close / split / tabs).
//
// Deltas and snapshots share ONE revision counter, so the renderer sees a
// single totally ordered stream: a delta at revision N reflects the backend
// state at N, and a snapshot at N supersedes every delta at or below N. Only
// `active_workspace` moves `active_workspace_id` — and only because it is
// produced by a user-initiated activation, never by a background refresh, so
// it can't clobber an optimistic selection it didn't itself confirm.

/** The git-metadata subset of `WorkspaceSnapshot` carried by a
 *  `workspace_git` delta. Field names match the snapshot's own, so applying
 *  the delta is a spread. */
export interface WorkspaceGitDelta {
  is_git: boolean;
  git_branch: string | null;
  git_ahead: number;
  git_behind: number;
  git_additions: number;
  git_deletions: number;
  git_changed_files: number;
}

/** Everything `activate_workspace` mutates, so the renderer can reproduce
 *  the post-switch snapshot without the full 500KB+ emit. Mirrors
 *  `AppStateStore::record_workspace_switch` — the contract is documented
 *  field-by-field in `applyDeltaToSnapshot`. */
export interface ActiveWorkspaceDelta {
  domain: "active_workspace";
  /** New `active_workspace_id`. Always a workspace the backend knows. */
  workspace_id: string;
  /** `active_workspace_id` before the switch; `null` when nothing was
   *  active. Equal to `workspace_id` on a re-activation. */
  previous_workspace_id: string | null;
  /** ms since epoch: the target's new `last_visited_at`. */
  last_visited_at: number;
  /** The previous workspace's new `last_visited_at` (leaving counts as
   *  having seen it); `null` when there was none or it no longer exists. */
  previous_last_visited_at: number | null;
  /** Panes whose `"review"` status the switch cleared — delete each from
   *  `pane_statuses`. Usually empty. */
  cleared_review_pane_ids: string[];
}

export type AppStateDelta =
  | { domain: "workspace_git"; workspace_id: string; git: WorkspaceGitDelta }
  | { domain: "detected_ports"; ports: PortInfoSnapshot[] }
  | {
      domain: "pane_status";
      pane_id: string;
      /** `null` clears the pane's entry — the map only stores non-idle panes. */
      status: PaneStatus | null;
    }
  | ActiveWorkspaceDelta;

/** Payload of the `app-state-delta` event. */
export interface RevisionedDelta {
  revision: number;
  /** The backend process that stamped `revision` — see
   *  `AppStateSnapshot.snapshot_instance`. A delta from a restarted backend
   *  has no valid baseline to patch and opens a resync instead. */
  instance?: string;
  delta: AppStateDelta;
}

/** Payload of the `app-state-revision` heartbeat: the backend's current
 *  revision counter, with no snapshot attached. */
export interface RevisionHeartbeat {
  revision: number;
  /** The backend process that owns `revision` — see
   *  `AppStateSnapshot.snapshot_instance`. A token change is a resync on its
   *  own, whatever the revision numbers say. */
  instance?: string;
}

// ── Presets ──

export type LaunchMode = "split_pane" | "new_tab";

/** Mirror of the Rust `PresetKind` enum. `cli` is the classic
 *  terminal-launch preset; `chat_agent` is a native agent-chat preset
 *  that spawns an `agent_chat` pane instead of a CLI subprocess. The
 *  frontend `materializeWithPreset` dispatches on this field. */
export type PresetKind = "cli" | "chat_agent";

/** Structured "agent launcher" configuration (mirror of the Rust
 *  `presets::PresetLaunchConfig`). Present when a preset was built with the
 *  structured editor; `null` for raw command presets. The model/reasoning/
 *  context are NOT baked into the command — they ride in `model_selection`
 *  and are applied at launch via `apply_model_selection` (the same path the
 *  New Workspace dialog uses). The prompt is baked into
 *  `TerminalPreset.commands[0]` as a trailing positional arg. */
export interface PresetLaunchConfig {
  /** Base agent invocation (binary + autonomy flag), no prompt or model. */
  agent_command: string;
  /** Model / reasoning / context, applied at launch. */
  model_selection: ModelSelection;
  /** Free-form prompt passed to the agent (may be empty). */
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
  /** Defaults to `"cli"` on the Rust side for presets persisted
   *  before this field existed. */
  kind: PresetKind;
  /** Structured agent-launcher config, when built with the structured
   *  editor. `null`/absent for raw command presets. */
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

/** A suggested run command and the file it was detected from. */
export interface RunCandidate {
  command: string;
  source: string;
}

// ── Theme ──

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

export interface ShellAppearance {
  font_family: string;
}

// ── Search / Files ──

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

/** Result row from `list_project_files` (Step 8 Stage 1). Used for the
 *  `@` mention popup and `+ → File…` picker in the chat composer. */
export interface FileMatch {
  /** Path relative to cwd. */
  path: string;
  /** Absolute, canonicalized path. */
  absolute_path: string;
  /** Fuzzy-match score; higher is better. `0` for empty-query / alphabetical. */
  score: number;
}

/** Top-level outline entry surfaced when a large file is truncated.
 *  Step 8 Stage 2: regex-extracted declarations per language; Stage 7
 *  promotes to tree-sitter for richer extraction. */
export interface OutlineEntry {
  /** Coarse declaration kind: "function", "class", "type", "trait",
   *  "impl", "mod", "enum", "struct", "interface", "heading", etc.
   *  Free-form by design — UI just displays as-is. */
  kind: string;
  /** Symbol name (the captured identifier or, for headings, the
   *  heading text). */
  name: string;
  /** 1-indexed line number where the declaration was found. */
  line: number;
}

/** Result row from `list_project_folders` (Step 8 Stage 3). Used for
 *  the `+ → Folder…` picker. Derives directory prefixes from the
 *  same file-walk cache as `FileMatch`. */
export interface FolderMatch {
  /** Path relative to cwd, no trailing slash. */
  path: string;
  /** Absolute, canonicalized path. */
  absolute_path: string;
  /** Fuzzy-match score; `0` for empty-query / alphabetical. */
  score: number;
  /** Immediate-children count (files + dirs at depth 1). */
  item_count: number;
}

/** Backend response for `read_folder_for_attachment` (Step 8 Stage 3).
 *  Carries a pre-rendered unicode tree (depth-bounded) plus the true
 *  pre-truncation item count. */
export interface FolderAttachmentInfo {
  absolutePath: string;
  relativePath: string | null;
  /** Pre-rendered unicode tree, depth-bounded by the caller's
   *  `max_depth`. Truncated at 100 entries with a trailing
   *  "… N more entries" marker. */
  tree: string;
  /** Exact unless the backend stopped at its folder-walk limit. */
  itemCount: number;
  itemCountLowerBound?: boolean;
}

/** Backend response for `read_file_for_attachment` (Step 8 Stage 2).
 *  Reports text/binary, full-vs-truncated content, and an outline
 *  when truncated. The frontend's chip preview + injection block both
 *  derive from this struct. */
export interface FileAttachmentInfo {
  /** Echo of the input absolute path — agent uses this for Read/Grep. */
  absolutePath: string;
  /** Path relative to `cwd` if the file is under it; else null. */
  relativePath: string | null;
  /** Total line count, or count of the scanned prefix when bounded. */
  lineCount: number;
  lineCountLowerBound?: boolean;
  /** File size in bytes. */
  bytes: number;
  /** File extension as a hint for code fences. `null` for extension-less files. */
  language: string | null;
  /** False for binary files (null-byte sniff in first 8KB). */
  isText: boolean;
  /** Full text for ≤200KB / ≤1500-line files; first-50-lines preview for
   *  larger files; empty for binaries. */
  content: string;
  /** True when `content` is a preview, not the full file. */
  truncated: boolean;
  /** Top-level declarations extracted when truncated. Null otherwise. */
  outline: OutlineEntry[] | null;
}

// ── Web Remote Access ─────────────────────────────────────────────────
//
// Wire types for the embedded web-remote server (default-off HTTP+WS
// second frontend). These mirror the Rust structs in
// `src-tauri/src/web_remote/` exactly — serde serializes them
// snake_case, so every field name below matches the Rust field name.
// The `web-remote-state-changed` event payload is `WebRemoteStatus`.

/** Persisted, user-controlled server config. Mirrors
 *  `web_remote::WebRemoteConfig`. */
export interface WebRemoteConfig {
  enabled: boolean;
  port: number;
  require_approval: boolean;
  /** Which interfaces the server binds: `all` (0.0.0.0) | `tailscale`
   *  (tailnet + loopback) | `loopback` (this device only). Optional so a
   *  config persisted before the field existed loads as `all`; the Rust
   *  payload always sends it. */
  bind_scope?: WebRemoteBindScope;
  /** Account mode (Stage A) master toggle. When on, a browser can sign in with
   *  the desktop's Codemux account via `POST /api/pair-account` instead of a
   *  pairing code. Optional so legacy configs load as off. */
  account_mode_enabled?: boolean;
  /** "Trust browsers on my account without approval" opt-out. When off
   *  (default), account-minted sessions start pending approval regardless of
   *  `require_approval`; when on they connect immediately. */
  trust_account_browsers?: boolean;
  /** Master toggle for the from-anywhere iroh (relay) transport. When on and
   *  the server is enabled, the desktop binds an iroh endpoint reachable by
   *  `node_id`. Optional so legacy configs load as off. */
  relay_mode_enabled?: boolean;
}

/** Bind-scope choices for the remote server. Mirrors the `BIND_SCOPE_*`
 *  constants in `web_remote::mod`. */
export type WebRemoteBindScope = "all" | "tailscale" | "loopback";

/** A paired device row as shown in the device-management UI. Mirrors
 *  `web_remote::SessionView`. */
export interface WebRemoteSessionView {
  id: string;
  /** Device name the browser reported at pairing time. */
  name: string | null;
  /** Raw `User-Agent` captured at pairing time. */
  user_agent: string | null;
  /** RFC3339 timestamp. */
  created_at: string;
  /** RFC3339 timestamp, or null if it never reconnected. */
  last_seen_at: string | null;
  /** Approved to connect. `false` = pending approval. */
  approved: boolean;
  /** Has at least one live WebSocket right now. */
  connected: boolean;
  /** How the device was admitted: `"pair"` (pairing token) or `"account"`
   *  (signed into the desktop's Codemux account). Optional so legacy fixtures
   *  need not enumerate it; the Rust payload always sends it. */
  source?: string;
}

export interface BlockedRelayBrowser {
  id: string;
  name: string | null;
}

/** Live server + device state. Returned by `web_remote_status` and
 *  emitted as the `web-remote-state-changed` payload. Mirrors
 *  `web_remote::WebRemoteStatus`. */
export interface WebRemoteStatus {
  /** Kill switch for every way in. Off → nothing listens or registers. */
  enabled: boolean;
  /** Whether the LAN listener (the "On my network" way in) is bound now. */
  running: boolean;
  /** Whether the LAN listener is switched on under the kill switch. Optional
   *  so legacy fixtures need not enumerate it; absent means on (before the
   *  split, `enabled` *was* the listener). */
  lan_enabled?: boolean;
  port: number;
  require_approval: boolean;
  /** Which interfaces the server binds: `all` | `tailscale` | `loopback`.
   *  Optional so existing status fixtures need not enumerate it; the Rust
   *  payload always sends it. */
  bind_scope?: WebRemoteBindScope;
  /** Raw live-WebSocket count (a single device with two tabs counts
   *  twice). */
  active_connections: number;
  /** Distinct paired devices with at least one live WebSocket right now.
   *  This is the "remote sessions active" signal the desktop updater's
   *  defer-while-remote policy keys off (Stage 3b). */
  connected_sessions: number;
  sessions: WebRemoteSessionView[];
  /** Whether the desktop updater found an update ready to install. The
   *  desktop frontend publishes this (the web client has no updater plugin)
   *  so a paired browser can offer a "desktop update available" prompt.
   *  Optional so existing status fixtures need not enumerate it; the Rust
   *  payload always sends it. */
  update_available?: boolean;
  /** Version of the available desktop update, when `update_available`. */
  update_version?: string | null;
  /** Account mode (Stage A) master toggle. Optional so existing status fixtures
   *  need not enumerate it; the Rust payload always sends it. */
  account_mode_enabled?: boolean;
  /** The "trust account browsers without approval" opt-out. */
  trust_account_browsers?: boolean;
  /** Whether the desktop is currently signed into a Codemux account — account
   *  mode can only verify "same account" while it is. */
  account_signed_in?: boolean;
  /** Master toggle for the from-anywhere iroh (relay) transport (Stage C).
   *  Optional so existing status fixtures need not enumerate it; the Rust
   *  payload always sends it. */
  relay_mode_enabled?: boolean;
  /** The device's stable iroh `node_id` (a browser on the hosted origin dials
   *  this), when relay mode has ever been enabled. `null` otherwise. */
  iroh_node_id?: string | null;
  /** Whether this desktop is currently registered with the account device
   *  registry (discoverable by a browser signed into the same account by
   *  `node_id`). Only meaningful while relay mode is on and the desktop is
   *  signed in; `false` when signed out or the registry is unreachable.
   *  Optional so existing status fixtures need not enumerate it; the Rust
   *  payload always sends it. */
  device_registered?: boolean;
  /** The stable device id this desktop registers under, once a registration
   *  attempt has run. `null` before then. Mirrors the same-named field on
   *  {@link WebRemoteRegistrationStatus}. */
  device_id?: string | null;
  /** Why the LAN listener is not bound even though remote access and its own
   *  switch are on (port in use, no tailnet address for the `tailscale`
   *  scope…). `null` while it is bound or not wanted. The backend keeps
   *  retrying while set. */
  bind_error?: string | null;
  /** Whether the from-anywhere (relay) endpoint is actually up — unlike
   *  `relay_mode_enabled`, which is only the persisted intent. Independent of
   *  `running`: relay mode needs no LAN listener. */
  relay_running?: boolean;
  /** The last device-registration failure, carried live on every broadcast
   *  (`null` when registered, not yet attempted, or relay is off). Also covers
   *  the relay endpoint failing to start ("relay transport couldn't start: …"),
   *  so there is no separate relay error. */
  registration_error?: string | null;
}

/** Control-plane registration state for the from-anywhere iroh transport.
 *  Returned by `web_remote_registration_status`. Mirrors
 *  `web_remote::registration::RegistrationStatus` (serde default = snake_case).
 *  Registration is best-effort and only runs while relay mode is on and the
 *  desktop is signed into a Codemux account. */
export interface WebRemoteRegistrationStatus {
  /** The device is currently registered with the control plane. */
  registered: boolean;
  /** Stable per-install device id sent at registration, when known. */
  device_id?: string | null;
  /** Display name this device registers under — the machine hostname. Always
   *  present from a current backend (it is a local fact, so it is filled in
   *  even before the first registration attempt); optional here because an
   *  older backend omits the field entirely. */
  name?: string | null;
  /** The iroh `node_id` registered for this device, when known. */
  node_id?: string | null;
  /** RFC3339 timestamp of the last successful registration heartbeat. */
  last_registered_at?: string | null;
  /** Last registration error, for diagnostics (`null` when healthy). */
  last_error?: string | null;
}

/** Result of `web_remote_create_pairing`. QR rendering is the
 *  frontend's job. Mirrors `web_remote::PairingInfo`. */
export interface WebRemotePairingInfo {
  /** Relative link a browser opens to auto-pair: `/#pair=<token>`. */
  url_path: string;
  token: string;
  /** RFC3339 expiry timestamp. */
  expires_at: string;
}

/** One reachable place a browser could load the UI. Mirrors
 *  `web_remote::endpoints::Endpoint`. */
export interface WebRemoteEndpoint {
  /** `loopback` | `lan` | `tailnet` | `magicdns`. */
  kind: string;
  /** Coarse UI grouping: `this_device` | `local_network` | `tailscale` |
   *  `other`. Drives the labelled sections in the settings panel. */
  group: string;
  /** IP literal or DNS hostname (no scheme, no port). */
  host: string;
  port: number;
  /** Ready-to-copy `http(s)://host:port` URL. */
  url: string;
  /** Whether a browser treats this origin as a secure context. Only
   *  loopback qualifies over plain HTTP. */
  secure: boolean;
  /** The single best "reach from anywhere" endpoint, surfaced with a
   *  "Recommended" chip. At most one endpoint carries this. */
  recommended: boolean;
  /** Short human hint for the settings UI. */
  label: string;
}

/** `active` is sweeping; `exhausted` stopped after its automatic attempts
 *  (see `stop_reason`); `ended` stopped because the pull request was merged
 *  or closed, or the chat or workspace went away. */
export type PrWatchState = "active" | "exhausted" | "ended";

/** A chat's watch on a pull request (`pr_watch_status`). */
/** An open `request_secret` card (`commands/secret_requests.rs`). */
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
  /** Automatic fix attempts (failing checks or a conflict) allowed. */
  max_attempts: number;
  /** Fix attempts spent since the checks were last all green. */
  attempts: number;
  /** Comment-only wakes since the head last moved. */
  comment_streak: number;
  head_sha: string | null;
  last_checked_at_ms: number | null;
  last_wake_at_ms: number | null;
  /** e.g. "2 checks failed, 1 new comment". */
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

/** Why a file in a turn diff carries no patch: a binary file, a file over
 *  the per-file limit, or the turn's patch budget running out first. */
export type TurnDiffPatchOmitted = "binary" | "too_large" | "budget";

export interface TurnDiffFile {
  /** Path after the turn, relative to the repository root. */
  path: string;
  /** Path before the turn, for renames and copies. */
  old_path: string | null;
  change: TurnDiffChange;
  additions: number;
  deletions: number;
  binary: boolean;
  /** This file's unified diff, starting at its `diff --git` header. */
  patch: string | null;
  patch_omitted: TurnDiffPatchOmitted | null;
}

/** What one agent turn changed: a git diff between worktree snapshots taken
 *  right before and right after the turn. Untracked files are included;
 *  ignored files are not. */
export interface AgentChatTurnDiff {
  thread_id: string;
  turn_id: string;
  /** `in_progress` while the turn runs; `files` is empty until it settles. */
  status: "ready" | "in_progress";
  /** Root of the repository the file paths are relative to. */
  repo_root: string;
  before_commit: string;
  after_commit: string | null;
  /** Capped list; the counts below cover every changed file. */
  files: TurnDiffFile[];
  files_changed: number;
  additions: number;
  deletions: number;
  /** Files were left out of `files` or lost their patch to the budget. */
  truncated: boolean;
}

export interface ChatForkDestination {
  provider: AgentChatProviderKind;
  model: string | null;
}

/** A chat forked by `agent_chat_fork_thread`, ready to open. */
export interface ChatForkCreated {
  thread_id: string;
  provider: AgentChatProviderKind;
  title: string;
  workspace_id: string;
  cwd: string;
}

/** Where a forked chat came from (`agent_chat_fork_origin`). */
export interface ChatForkOrigin {
  source_thread_id: string;
  source_title: string | null;
  source_exists: boolean;
  /** The fork's last copied transcript row; later rows are its own. */
  boundary_message_id: number | null;
  copied_history?: boolean;
}

/** A paired phone-app session registered for push through the relay
 *  (`web_remote_push_devices`). The relay key never leaves the backend. */
export interface MobilePushDevice {
  session_id: string;
  relay_url: string;
  device_id: string;
  platform: "ios" | "android";
  label: string | null;
  /** JSON object of category → enabled (attention, complete, failure, pr). */
  categories: string;
  created_at_ms: number;
  updated_at_ms: number;
}
