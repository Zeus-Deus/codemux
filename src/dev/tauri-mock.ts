import type {
  AgentChatSendTurnInput,
  AgentChatSessionRecord,
  HostStatusView,
  HostView,
  LocalChatSession,
  McpServerRuntime,
  StaleWorktree,
} from "@/tauri/commands";
import type {
  AgentChatProviderKind,
  AgentChatTurnDiff,
  ChatForkOrigin,
  ProjectScripts,
} from "@/tauri/types";
import { randomUUID } from "@/lib/uuid";
/**
 * Dev-only Tauri runtime shim.
 *
 * Loaded EXCLUSIVELY by `main.tsx` under `npm run dev` (Vite serving the
 * frontend at localhost:1420 with no desktop window) when no real Tauri
 * runtime is present. The dual guard in `main.tsx`:
 *
 *     if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window)) {
 *       await import("./dev/tauri-mock");
 *     }
 *
 * guarantees two things:
 *   1. `import.meta.env.DEV` is statically `false` in production, so
 *      Rollup drops this dynamic-import branch entirely — `grep -r
 *      "tauri-mock" dist/` is empty after `npm run build`.
 *   2. The runtime `__TAURI_INTERNALS__` check keeps the shim dormant
 *      under `npm run tauri:dev`, where the real desktop WebView already
 *      injected `window.__TAURI_INTERNALS__`. So real-IPC behavior is
 *      byte-identical to today.
 *
 * How it works: every `@tauri-apps/api` surface — `invoke()`, the event
 * system (`listen`/`emit`/`once`), the window/app plugins, and the
 * `plugin-opener` / `plugin-updater` / `plugin-process` wrappers —
 * ultimately funnels through `window.__TAURI_INTERNALS__`.
 * We install a faithful enough `__TAURI_INTERNALS__` (plus the event
 * plugin internals) so the unmodified `@tauri-apps/api` code routes
 * every call into the command router below. No module aliasing needed.
 *
 * The command surface was enumerated once at implementation time (see
 * issue #40 §2). Boot-critical reads return hand-curated fixtures;
 * mutators update the in-memory `AppStateSnapshot` and re-emit
 * `app-state-changed` so the UI reflects the change; everything else
 * falls through to a logged, shape-safe default.
 */
import { workspaceLaunchScenario, streamWorkspaceLaunch, type MockWorkspaceLaunch } from "./workspace-launch-mock";
import { toolResultStatus } from "@/lib/agent-chat/codex-tool-outcome";
import { extractToolResultImages, toolResultImagePointers, withoutToolResultImages } from "@/lib/agent-chat/tool-result-images";
import { createAgentConnectorMock } from "./agent-connector-mock";
import { workflowMockHandlers } from "./workflow-mock";
import { createCustomAcpMock } from "./custom-acp-mock";
import { createProviderAccountsMock, mockAccountQuota, withAccountUsage } from "./provider-accounts-mock";
import { pluginMockHandlers } from "./plugin-mock";
import { platformPluginMockHandlers } from "./platform-plugin-mock";
import { seedEnvironmentsFromSearch } from "./environments-mock";
import { automationMockHandlers } from "./automations-mock";
import {
  delegationScenarioFromSearch,
  mockDelegatedChild,
  mockDurableContext,
  mockDelegatedChildParent,
  mockDelegatedChildTranscript,
  stopMockDelegatedChild,
  stopMockDelegationParent,
  streamDelegatedTask,
  type DelegatedTaskOptions,
  type MockDelegatedChild,
} from "./delegation-mock";
import { clearPrOverviewSnapshot } from "@/lib/pr-overview-snapshot";

import {
  MOCK_CHAT_THREAD_ID,
  MOCK_SECOND_CHAT_THREAD_ID,
  MOCK_DIRTY_ARCHIVE_ID,
  MOCK_HOME_DIR,
  MOCK_USER,
  MOCK_CHAT_IMAGES_ROOT,
  MOCK_REMOVED_LOCAL_IMAGES,
  MOCK_USER_IMAGE_DATA_URL,
  MOCK_WEB_REMOTE_PORT,
  MOCK_MONITORING_THREAD_ID,
  MOCK_USAGE_LIMIT_THREAD_ID,
  MOCK_RESTART_RESUME_THREAD_ID,
  MOCK_SUGGESTED_TASKS_THREAD_ID,
  MOCK_SUGGESTED_CHILD_THREAD_ID,
  MOCK_WORKFLOW_APPROVAL_THREAD_ID,
  MOCK_WORKFLOW_COMPLETE_THREAD_ID,
  MOCK_WORKFLOW_RUNNING_THREAD_ID,
  MOCK_CHECK_LOG_EXCERPT,
  MOCK_COMMITS_AHEAD,
  MOCK_CREATE_PR_DIRTY,
  MOCK_CREATE_PR_PATH,
  MOCK_LOCAL_ONLY_PATH,
  MOCK_PR_CHECKS,
  MOCK_PR_TIMELINES,
  MOCK_PR_DIFFS,
  MOCK_PR_HISTORY,
  MOCK_PR_OVERVIEW,
  MOCK_PR_TEMPLATE,
  MOCK_PR_TEMPLATE_ROOT,
  MOCK_PR_VIEWER,
  MOCK_PR_REVIEW_REQUESTS,
  MOCK_PR_INLINE_COMMENTS,
  MOCK_PR_REVIEW_THREADS,
  MOCK_PR_PATH_TO_NUMBER,
  MOCK_PR_REVIEWS,
  MOCK_TEMPLATE_PATH_PATTERN,
  MOCK_UNREACHABLE_ROOT,
  MOCK_PULL_REQUESTS,
  MOCK_SUBMIT_FAILURE_PR,
  createSeedAppState,
  mockListDirectory,
  mockReadFile,
  mockWebRemoteEndpoints,
  mockUsageSummary,
  mockUsageExportCsv,
  mockUsageQuota,
  mockUsagePriceOverrides,
  mockSetUsagePriceOverride,
  mockWebRemotePairing,
  mockWebRemoteSessions,
  mockPushDevices,
  richChatTurnEnvelopes,
  monitoringEnvelopes,
  usageLimitEnvelopes,
  restartResumeEnvelopes,
  suggestedTasksEnvelopes,
  suggestedTasksFollowUpRows,
  subagentTurnEnvelopes,
  workflowApprovalEnvelopes,
  workflowCompleteEnvelopes,
  workflowRunningEnvelopes,
} from "./mock-fixtures";
import { HTML_RENDER_FIXTURE_HTML, HTML_RENDER_FIXTURE_TITLE } from "./html-render-fixture";
import { codexNativeToolEnvelopes } from "./codex-native-tools-fixture";
import {
  STRESS_THREAD_PREFIX,
  getStressFixture,
  stressChatTranscript,
} from "./stress-fixture";
import type {
  ScrollbackMeta,
  ScrollbackPayload,
  ScrollbackRestore,
} from "@/tauri/commands";
import type {
  AgentBrowserSession,
  AppStateDelta,
  AppStateSnapshot,
  ArchivedWorkspaceSnapshot,
  CheckInfo,
  ChatModelInfo,
  FeatureFlags,
  GitHubIssue,
  PaneStatus,
  PaneNodeSnapshot,
  PresetStoreSnapshot,
  PrReviewThread,
  ProviderOperations,
  PullRequestInfo,
  ReviewComment,
  InlineReviewComment,
  SurfaceSnapshot,
  TabSnapshot,
  TerminalPreset,
  ProviderChatCapabilities,
  ProviderHealthReport,
  ResourceMetricsSnapshot,
  RevisionedDelta,
  ThemeColors,
  UserSettings,
  WebRemoteBindScope,
  WebRemoteRegistrationStatus,
  BlockedRelayBrowser,
  WebRemoteSessionView,
  WebRemoteStatus,
  WorkspaceSnapshot,
  PrWatchStatus,
} from "@/tauri/types";

console.log(
  "%c[dev mock] installed",
  "color:#f59e0b;font-weight:bold",
  "— Tauri IPC is mocked. Run `npm run tauri:dev` for real IPC.",
);

// ── Mutable seed state ──────────────────────────────────────────────

let appState: AppStateSnapshot = createSeedAppState();
// Synthetic, browser-only histories: never reads native provider files.
const serviceTierFixture = new URLSearchParams(window.location.search).get("fixture") === "service-tiers";
const sessionImportFixture = new URLSearchParams(window.location.search).get("fixture") === "session-import";
// The CLI's own Codex sign-in is signed out; extra accounts sign in on their own.
const codexCliSignedOutFixture = new URLSearchParams(window.location.search).get("fixture") === "codex-cli-signed-out";
if (sessionImportFixture) {
  appState = { ...appState, workspaces: [], active_workspace_id: "", archived_workspaces: [], pane_statuses: {} };
}
// `?fixture=many-projects`: a long history of projects whose work is all
// settled — one touched yesterday, the rest weeks ago — for the Projects
// view's "N more projects" footer and Settled shelf.
const MANY_PROJECTS_SETTLED: { id: string; at: number }[] = [];
if (new URLSearchParams(window.location.search).get("fixture") === "many-projects") {
  const template = appState.workspaces[0];
  const day = 86_400_000;
  const old = [
    "website", "parser", "field-notes", "api-gateway", "dotfiles", "ml-sandbox",
    "invoice-tool", "game-jam", "blog", "infra", "design-system", "cli-utils",
  ].map((name, i) => ({ name, ago: (12 + i * 3) * day, count: 1 + (i % 3) }));
  const projects = [{ name: "docs-site", ago: day, count: 2 }, ...old];
  const extra: WorkspaceSnapshot[] = [];
  for (const { name, ago, count } of projects) {
    const root = `${MOCK_HOME_DIR}/projects/${name}`;
    for (let i = 0; i < count; i += 1) {
      const id = `ws-history-${name}-${i}`;
      const at = Date.now() - ago - i * 3_600_000;
      extra.push({
        ...template,
        workspace_id: id,
        title: `${name} task ${i + 1}`,
        cwd: root,
        project_root: root,
        worktree_path: null,
        parent_workspace_id: null,
        pinned_at: null,
        tabs: [],
        surfaces: [],
        active_tab_id: "",
        active_surface_id: "",
        last_active_at: at,
        last_visited_at: at,
      });
      MANY_PROJECTS_SETTLED.push({ id, at });
    }
  }
  appState = { ...appState, workspaces: [...extra, ...appState.workspaces] };
}
const MOCK_RECENT_PROJECTS = [
  { path: `${MOCK_HOME_DIR}/code/parser`, name: "parser", last_opened_at: "2026-10-05T09:12:00Z" },
  { path: `${MOCK_HOME_DIR}/code/field-notes`, name: "field-notes", last_opened_at: "2026-10-03T16:40:00Z" },
  { path: `${MOCK_HOME_DIR}/code/api-gateway`, name: "api-gateway", last_opened_at: "2026-09-29T11:05:00Z" },
];
seedEnvironmentsFromSearch(window.location.search);
// `?mockScenario=delegation…`: the seeded chat starts empty, as a Claude chat
// in Full access, and plays the delegation flow once its channel attaches.
const delegationScenario = delegationScenarioFromSearch(window.location.search);
let delegationScenarioStarted = false;
const workspaceScenario = workspaceLaunchScenario(window.location.search);
let workspaceScenarioStarted = false;
if (delegationScenario || workspaceScenario) {
  const asClaude = (node: PaneNodeSnapshot): PaneNodeSnapshot =>
    node.kind === "split"
      ? { ...node, children: node.children.map(asClaude) }
      : node.kind === "agent_chat" && node.thread_id === MOCK_CHAT_THREAD_ID
        ? { ...node, provider: "claude" }
        : node;
  appState = {
    ...appState,
    workspaces: appState.workspaces.map((workspace) => ({
      ...workspace,
      surfaces: workspace.surfaces.map((surface) => ({
        ...surface,
        root: asClaude(surface.root),
      })),
    })),
  };
}
if (workspaceScenario) {
  appState = {
    ...appState,
    active_workspace_id: "ws-codemux-chat",
    workspaces: appState.workspaces.filter((workspace) => workspace.workspace_id === "ws-codemux-chat").map((workspace) => ({ ...workspace, title: "Parallel bug fixes", linked_issue: null })),
  };
}
const mockLocalSessions: LocalChatSession[] = [
  { source_id: "claude:synthetic-parser", provider: "claude", title: "Fix the parser edge case", cwd: "/demo/parser", last_active_at: "2026-09-29T10:00:00Z", message_count: 2, already_imported: false },
  { source_id: "codex:synthetic-tests", provider: "codex", title: "Review the parser tests", cwd: "/demo/parser", last_active_at: "2026-09-28T14:00:00Z", message_count: 2, already_imported: false },
  { source_id: "codex:synthetic-docs", provider: "codex", title: "Document the setup steps", cwd: "/demo/docs", last_active_at: "2026-09-27T09:00:00Z", message_count: 2, already_imported: false },
];
const mockImportedRecords = new Map<string, AgentChatSessionRecord>();
const mockImportedPayloads = new Map<string, string[]>();
// Chat forks made in this session: the fork's session row, its copied
// transcript, and where it came from.
const mockForkRecords = new Map<string, AgentChatSessionRecord>();
const mockForkPayloads = new Map<string, string[]>();
const mockForkOrigins = new Map<string, ChatForkOrigin>();
let stressDeltaTimer: number | null = null;
let stressDeltaCount = 0;
let providerRuntimeCommandCount = 0;

const PROVIDER_RUNTIME_COMMANDS = new Set([
  "agent_chat_provider_health",
  "list_chat_provider_capabilities",
  "agent_chat_start_session",
]);

function findWorkspace(id: unknown): WorkspaceSnapshot | undefined {
  return appState.workspaces.find((w) => w.workspace_id === id);
}

function mockGithubIssue(linked: NonNullable<WorkspaceSnapshot["linked_issue"]>): GitHubIssue {
  return {
    ...linked,
    assignees: ["mock-dev"],
    url: `https://github.com/mock/repo/issues/${linked.number}`,
    body:
      "Seeded by the dev mock runtime so the issue-detail popover is " +
      "fully exercisable in a plain browser.\n\nIn the real app this " +
      "body comes from `gh issue view`.",
    comments: [],
    totalComments: 0,
    updatedAt: null,
  };
}

function mockGithubIssuesByPath(path: string, search: unknown): GitHubIssue[] {
  const workspace = appState.workspaces.find((candidate) =>
    candidate.cwd === path || candidate.worktree_path === path || candidate.project_root === path,
  );
  if (!workspace) return [];
  const root = workspace.project_root ?? workspace.cwd;
  const issues = new Map<number, GitHubIssue>();
  for (const candidate of appState.workspaces) {
    if ((candidate.project_root ?? candidate.cwd) !== root || !candidate.linked_issue) continue;
    issues.set(candidate.linked_issue.number, mockGithubIssue(candidate.linked_issue));
  }
  const query = String(search ?? "").trim().replace(/^#/, "").toLowerCase();
  return [...issues.values()].filter((issue) =>
    !query || String(issue.number).includes(query) || issue.title.toLowerCase().includes(query),
  );
}

function firstLeafPaneId(node: PaneNodeSnapshot): string | null {
  if (node.kind !== "split") return node.pane_id;
  for (const child of node.children) {
    const paneId = firstLeafPaneId(child);
    if (paneId) return paneId;
  }
  return null;
}

/** Begin the fixture's sustained state-delta stream after the initial snapshot
 * has been requested. Starting earlier would manufacture a revision gap before
 * the renderer has a baseline. */
function startStressDeltaDriver(): void {
  const fixture = getStressFixture();
  if (!fixture || fixture.deltasPerSec <= 0 || stressDeltaTimer !== null) return;
  const active = findWorkspace(appState.active_workspace_id);
  const surface = active?.surfaces.find(
    (candidate) => candidate.surface_id === active.active_surface_id,
  );
  const paneId = surface ? firstLeafPaneId(surface.root) : null;
  if (!paneId) return;

  const statuses: Array<PaneStatus | null> = ["working", "review", null];
  const periodMs = Math.max(1, 1_000 / fixture.deltasPerSec);
  stressDeltaTimer = window.setInterval(() => {
    const status = statuses[stressDeltaCount % statuses.length];
    stressDeltaCount += 1;
    emitAppStateDelta({ domain: "pane_status", pane_id: paneId, status });
  }, periodMs);
}

// ── Changes pane mock state ──
//
// The dirty checkout's status, copied so Stage and Unstage in the Changes
// pane move rows between sections for the session.
const mockDirtyFiles: typeof MOCK_CREATE_PR_DIRTY = structuredClone(MOCK_CREATE_PR_DIRTY);

function setMockStaged(path: unknown, files: unknown, staged: boolean): void {
  if (String(path ?? "") !== MOCK_CREATE_PR_PATH || !Array.isArray(files)) return;
  for (const file of mockDirtyFiles) {
    if (!files.includes(file.path)) continue;
    file.is_staged = staged;
    file.is_unstaged = !staged;
  }
}

/** Two hunks and one long line, so hunk navigation and soft wrap have
 *  something to act on. */
function mockFileDiff(file: string): string {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -1,6 +1,8 @@",
    ' import { useEffect, useRef } from "react";',
    '-import { subscribe } from "./events";',
    '+import { openChannel } from "@/lib/agent-chat/channel";',
    '+import type { ChannelEvent } from "@/lib/agent-chat/channel";',
    " ",
    " const RECONNECT_DELAY_MS = 500;",
    "+const MAX_BUFFERED_EVENTS = 256;",
    " ",
    "@@ -40,7 +42,12 @@ export function useChannel(threadId: string) {",
    "   const queue = useRef<ChannelEvent[]>([]);",
    "   useEffect(() => {",
    "-    return subscribe(threadId, (event) => queue.current.push(event));",
    "+    const channel = openChannel(threadId, { bufferLimit: MAX_BUFFERED_EVENTS, reconnectDelayMs: RECONNECT_DELAY_MS, onOverflow: (dropped) => console.warn(`channel ${threadId} dropped ${dropped} events while the view was hidden`) });",
    "+    channel.on((event) => {",
    "+      queue.current.push(event);",
    "+    });",
    "+    return () => channel.close();",
    "   }, [threadId]);",
    " ",
    "   return queue;",
    "",
  ].join("\n");
}

// ── Pull request mock state ──
//
// The fixture map is the seed; this is the copy the mutators write to,
// so merging or editing a PR in the browser sticks for the session
// without the fixture module ever being touched.
const mutablePrs: Record<number, PullRequestInfo> = structuredClone(MOCK_PULL_REQUESTS);
const mutablePrReviews: Record<number, ReviewComment[]> = {};
/** Inline comments posted during the session, on top of the fixture. */
const mutablePrInline: Record<number, InlineReviewComment[]> = {};
/** PRs whose branch has been rewritten by `__codemuxMockForcePush`. */
const forcePushedPrs = new Set<number>();

function mutablePr(number: number): PullRequestInfo | undefined {
  return mutablePrs[number];
}

/** Threads mutate here (reply, resolve) the way they would host-side. */
const mutablePrThreads: Record<number, PrReviewThread[]> = {};

function threadsFor(number: number): PrReviewThread[] {
  return (mutablePrThreads[number] ??= structuredClone(
    MOCK_PR_REVIEW_THREADS[number] ?? [],
  ));
}

/** Whether the seeded reply always fails — see `__codemuxMockThreadReplyFail`. */
let mockThreadReplyFails = false;

/** How long a reply takes. Long enough to see the in-flight state by
 *  default; `__codemuxMockThreadReplyDelay` stretches it further. */
let mockThreadReplyDelayMs = 400;

function withThreadOps(operations: ProviderOperations): ProviderOperations {
  if (mockThreadOpsDeclared) return operations;
  return { ...operations, thread_reply: false, thread_resolve: false };
}

/** The seeded host for a checkout or project root, resolved the way
 *  `check_provider_auth` resolves it. */
function providerKindAt(path: string): string {
  const workspace = appState.workspaces.find(
    (w) => w.cwd === path || w.project_root === path,
  );
  return workspace?.provider_kind ?? "github";
}

/**
 * The refusal the real command layer raises for an operation the host's
 * adapter never declared — `check_operation` in `commands/github.rs`,
 * word for word.
 *
 * The mock has to raise it too. A host whose rows appear here but are
 * refused in production is not a fixture of the app; it is a demo of a
 * different product, and the divergence only ever surfaces as a bug
 * report about a page that "worked in dev". Returned rather than thrown
 * so a handler can gate on it in one line.
 */
function undeclaredRefusal(
  path: string,
  op: keyof ProviderOperations,
  describe: string,
): string | null {
  const kind = providerKindAt(path);
  const operations = withThreadOps(MOCK_PROVIDER_OPERATIONS[kind] ?? NO_MOCK_OPERATIONS);
  if (operations[op]) return null;
  const name = PROVIDER_DISPLAY_NAMES[kind] ?? "an unrecognised host";
  return (
    `${name} does not declare this operation — Codemux cannot ${describe} here. ` +
    "Open it in the browser instead."
  );
}

/** `ProviderKind::display_name` in `git_provider/detect.rs`. */
const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  bitbucket: "Bitbucket",
  azure_devops: "Azure DevOps",
};

function inlineCommentsFor(number: number): InlineReviewComment[] {
  return (mutablePrInline[number] ??= [...(MOCK_PR_INLINE_COMMENTS[number] ?? [])]);
}

/** The diff the Code tab gets: the rewritten one once a force-push has
 *  been simulated for this PR. */
function prDiffFor(number: number, full: boolean): string {
  const entry = MOCK_PR_DIFFS[number];
  if (!entry) return "";
  if (!full) return entry.nameOnly;
  return forcePushedPrs.has(number) ? (entry.afterForcePush ?? entry.full) : entry.full;
}

/** Pull requests opened through the form this session, by checkout path. */
const createdPrPaths: Record<string, number> = {};

/** Numbers for pull requests created during the session. Deliberately
 *  above every seeded number so nothing can collide. */
let nextMockPrNumber = 900;

/** The PR for a checkout path, via the seeded path→number map. */
function prForPath(path: unknown): PullRequestInfo | undefined {
  const key = String(path ?? "");
  const number = createdPrPaths[key] ?? MOCK_PR_PATH_TO_NUMBER[key];
  return number == null ? undefined : mutablePrs[number];
}

/** The CI rollup the backend reduces host-side, reproduced here from
 *  the same seeded checks the detail column renders. */
function rollupOf(number: number): string {
  const checks = MOCK_PR_CHECKS[number] ?? [];
  if (checks.length === 0) return "none";
  if (checks.some((c) => c.conclusion === "fail")) return "failing";
  if (checks.some((c) => c.conclusion === "pending")) return "pending";
  return "passing";
}

/**
 * Session overrides for the two things a pull-request toast watches.
 *
 * Written by `__codemuxMockReviewRequest` / `__codemuxMockCiFail` so the
 * two toasts can be fired on demand rather than waited for: both are
 * *transitions*, so nothing seeded as already-failing could ever raise
 * one.
 */
const reviewRequestOverrides: Record<number, string[]> = {};
const checksRollupOverrides: Record<number, string> = {};
/** The per-check list behind a forced rollup, so the toast can name the
 *  check that failed and [Fix] can hand an agent something specific. */
const checksDetailOverrides: Record<number, CheckInfo[]> = {};

/**
 * One overview row, derived from the PR the detail column will open.
 *
 * `carriesChecks` mirrors the real split: the gh path answers `null` and
 * pays for a second call, while the glab path reads the pipeline off the
 * merge request list it already fetched and answers in one. Both are
 * exercised in dev because the mock's roots include both products.
 */
function overviewItem(number: number) {
  const pr = mutablePrs[number];
  if (!pr) return null;
  return {
    number: pr.number,
    title: pr.title,
    author: pr.author ?? "",
    head_branch: pr.head_branch,
    is_draft: pr.is_draft,
    // Neither product serves line counts on a list call: gh is asked for
    // them by the stats half, and GitLab would charge a diff-stat
    // request per row, so its rows never get them at all.
    additions: null,
    deletions: null,
    review_decision: pr.review_decision,
    // Never measured on the list call, by either product.
    checks: null,
    review_requested_from:
      reviewRequestOverrides[number] ?? MOCK_PR_REVIEW_REQUESTS[number] ?? [],
    updated_at: pr.updated_at,
    url: pr.url,
  };
}

/** The rollup the stats call would report, session overrides included. */
function overviewRollup(number: number): string {
  return checksRollupOverrides[number] ?? rollupOf(number);
}

/**
 * How long each half of the overview takes.
 *
 * Both are shell-outs to a CLI in the real app, and a mock that answers
 * in zero milliseconds hides the two things this page was rebuilt for:
 * that the listing arrives before the checks do, and that the carried
 * paint is what stands in for the listing until it lands. 600 + 800 is
 * a plausible healthy repository and slow enough to watch.
 *
 * `window.__codemuxMockPrListDelay(ms)` / `__codemuxMockPrStatsDelay(ms)`
 * move them.
 */
/** Both knobs survive a reload, because the thing they exist to make
 *  visible — what the very first paint looks like — only happens on
 *  one. */
function storedDelay(key: string, fallback: number): number {
  const raw = Number(localStorage.getItem(`codemux:dev:${key}`));
  return Number.isFinite(raw) && raw >= 0 && raw > 0 ? raw : fallback;
}

let PR_LIST_DELAY_MS = storedDelay("pr-list-delay", 600);
let PR_STATS_DELAY_MS = storedDelay("pr-stats-delay", 800);

/** Session switches for the strip: the whole world unreachable, or just
 *  the slow half of it. Flipped from the console, not seeded. */
let prOverviewOutage = false;
let prStatsOutage = false;
/**
 * The host is reachable and refusing: the account's hourly API budget is
 * spent.
 *
 * Its own switch rather than a flavour of the outage above, because the
 * page treats it as its own thing — it stops polling instead of
 * retrying, and says when it will resume rather than offering a button
 * as the answer. Being able to see that state is the point of having it
 * here.
 */
let prBudgetSpent = false;

/** Console switches for the review gate; they survive a reload because
 *  the frontend caches a usable auth verdict for a minute. See
 *  `__codemuxMockNoRemote` and `__codemuxMockSignedOut` at the bottom. */
function storedFlag(key: string): boolean {
  try {
    return localStorage.getItem(`codemux:dev:${key}`) === "1";
  } catch {
    return false;
  }
}
function storeFlag(key: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(`codemux:dev:${key}`, "1");
    else localStorage.removeItem(`codemux:dev:${key}`);
  } catch {
    // Dev-only convenience; the session value still applies.
  }
}
/** personal-site behaves like a repository with no remote. */
let mockNoRemote = storedFlag("no-remote");
/** Every supported host's CLI reports signed out. */
let mockSignedOut = storedFlag("signed-out");

/** The checkout or root at `path` belongs to the project the no-remote
 *  knob strips the remote from. */
function mockLacksRemote(path: string): boolean {
  if (!mockNoRemote) return false;
  const siteRoot = appState.workspaces.find((w) => w.workspace_id === "ws-site-main")?.project_root;
  if (!siteRoot) return false;
  return appState.workspaces.some(
    (w) =>
      w.project_root === siteRoot &&
      (w.cwd === path || w.worktree_path === path || w.project_root === path),
  );
}

/** Verbatim what `gh pr list` prints when the GraphQL budget is gone. */
const RATE_LIMIT_REFUSAL =
  "GraphQL: API rate limit already exceeded for user ID 100132710.";

/**
 * The expensive half of one row.
 *
 * A row nothing can answer for is *omitted* rather than reported as
 * "none": the two mean different things, and only a host that actually
 * looked may say a pull request has no checks. The listing half never
 * fills `checks` at all — neither product does, which is the whole
 * reason this second call exists.
 */
function overviewStats(number: number) {
  const pr = mutablePrs[number];
  if (!pr) return null;
  if (checksRollupOverrides[number] == null && MOCK_PR_CHECKS[number] == null) {
    return null;
  }
  return {
    number,
    checks: overviewRollup(number),
    additions: pr.additions ?? null,
    deletions: pr.deletions ?? null,
  };
}

/** Mirror a PR state change onto every workspace carrying that PR, so
 *  the sidebar icon and the panel agree — the real backend does this
 *  through its 60s poll. */
function syncWorkspacePrState(number: number, state: string): void {
  let mutated = false;
  for (const ws of appState.workspaces) {
    if (ws.pr_number === number) {
      ws.pr_state = state;
      mutated = true;
    }
  }
  if (mutated) emitAppState();
}

/** Re-emit the current snapshot so subscribers (`useAppStateInit`) pick
 *  up an in-memory mutation, mirroring the backend's `emit_app_state`. */
/** Walk every workspace surface for the `agent_chat` pane bound to
 *  `threadId` — the mock's stand-in for the backend's thread→pane walk
 *  (`find_agent_chat_pane_id`). `null` when nothing carries the thread. */
function findChatPaneIdForThread(threadId: string): string | null {
  const walk = (node: PaneNodeSnapshot): string | null => {
    if (node.kind === "split") {
      for (const child of node.children) {
        const found = walk(child);
        if (found) return found;
      }
      return null;
    }
    return node.kind === "agent_chat" && node.thread_id === threadId
      ? node.pane_id
      : null;
  };
  for (const ws of appState.workspaces) {
    for (const surface of ws.surfaces) {
      const found = walk(surface.root);
      if (found) return found;
    }
  }
  return null;
}

function findChatPaneLocation(threadId: string): {
  workspace: WorkspaceSnapshot;
  surface: SurfaceSnapshot;
  paneId: string;
} | null {
  const walk = (node: PaneNodeSnapshot): string | null => {
    if (node.kind === "agent_chat" && node.thread_id === threadId)
      return node.pane_id;
    if (node.kind === "split") {
      for (const child of node.children) {
        const found = walk(child);
        if (found) return found;
      }
    }
    return null;
  };
  for (const workspace of appState.workspaces) {
    for (const surface of workspace.surfaces) {
      const paneId = walk(surface.root);
      if (paneId) return { workspace, surface, paneId };
    }
  }
  return null;
}

function emitAppState(): void {
  emitEvent("app-state-changed", appState);
}

/** The surface whose tree holds `paneId`, as a leaf or a split node. */
function findSurfaceForPane(
  paneId: unknown,
): { workspace: WorkspaceSnapshot; surface: SurfaceSnapshot } | null {
  const holds = (node: PaneNodeSnapshot): boolean =>
    node.pane_id === paneId ||
    (node.kind === "split" && node.children.some(holds));
  for (const workspace of appState.workspaces) {
    for (const surface of workspace.surfaces) {
      if (holds(surface.root)) return { workspace, surface };
    }
  }
  return null;
}

/** Publish a new snapshot with one surface patched, keeping every other
 *  object's reference so the store sees exactly what changed. */
function patchSurface(
  target: SurfaceSnapshot,
  patch: Partial<SurfaceSnapshot>,
): void {
  appState = {
    ...appState,
    workspaces: appState.workspaces.map((ws) =>
      ws.surfaces.includes(target)
        ? {
            ...ws,
            surfaces: ws.surfaces.map((surface) =>
              surface === target ? { ...surface, ...patch } : surface,
            ),
          }
        : ws,
    ),
  };
  emitAppState();
}

/** `node` with the subtree rooted at `paneId` swapped for `replace(it)`. */
function replacePaneNode(
  node: PaneNodeSnapshot,
  paneId: unknown,
  replace: (found: PaneNodeSnapshot) => PaneNodeSnapshot,
): PaneNodeSnapshot {
  if (node.pane_id === paneId) return replace(node);
  if (node.kind !== "split") return node;
  return {
    ...node,
    children: node.children.map((child) => replacePaneNode(child, paneId, replace)),
  };
}

/** One revision counter for every mock delta (activation and the stress
 *  driver alike), because the store requires deltas to be contiguous: two
 *  independent counters would hand it the same revision twice. The mock's
 *  full snapshots stay unrevisioned (revision 0 = "always apply", baseline
 *  untouched), so they interleave with this stream without disturbing it. */
let mockDeltaRevision = 0;

function emitAppStateDelta(delta: AppStateDelta): void {
  mockDeltaRevision += 1;
  const payload: RevisionedDelta = { revision: mockDeltaRevision, delta };
  emitEvent("app-state-delta", payload);
}

/** Replace a workspace with an updated copy. The renderer shares structure
 *  with the snapshot it already holds, so mutating that object in place would
 *  leave the next emit looking unchanged. */
function replaceWorkspace(
  workspaceId: string,
  update: (ws: WorkspaceSnapshot) => Partial<WorkspaceSnapshot>,
): void {
  appState = {
    ...appState,
    workspaces: appState.workspaces.map((w) =>
      w.workspace_id === workspaceId ? { ...w, ...update(w) } : w,
    ),
  };
}

/** Every leaf pane id under `node`, in tree order. */
function leafPaneIds(node: PaneNodeSnapshot): string[] {
  if (node.kind !== "split") return [node.pane_id];
  return node.children.flatMap(leafPaneIds);
}

/** Every leaf pane node under `node`, in tree order. */
function leafPaneNodes(node: PaneNodeSnapshot): PaneNodeSnapshot[] {
  if (node.kind !== "split") return [node];
  return node.children.flatMap(leafPaneNodes);
}

/** The agent-chat pane node with this id, anywhere in the snapshot.
 *  Returns undefined for synthetic pane ids the fixtures never
 *  materialised (the mock's create-pane fallback mints those). */
function findChatPaneNode(
  paneId: unknown,
): Extract<PaneNodeSnapshot, { kind: "agent_chat" }> | undefined {
  for (const ws of appState.workspaces) {
    for (const surface of ws.surfaces) {
      for (const node of leafPaneNodes(surface.root)) {
        if (node.kind === "agent_chat" && node.pane_id === paneId) return node;
      }
    }
  }
  return undefined;
}

// ── Event subsystem ─────────────────────────────────────────────────
//
// `@tauri-apps/api/event`'s `listen()` calls
// `invoke("plugin:event|listen", { event, target, handler })` where
// `handler` is an id returned by `transformCallback`. We keep the raw
// callbacks in `callbacks`, the per-event subscription map in
// `eventListeners`, and fan out on emit.

type RawCallback = (payload: unknown) => void;

const callbacks = new Map<number, { fn: RawCallback; once: boolean }>();
let nextCallbackId = 1;

// event name -> (eventId -> callbackId)
const eventListeners = new Map<string, Map<number, number>>();
let nextEventId = 1;

function transformCallback(fn: RawCallback, once = false): number {
  const id = nextCallbackId++;
  callbacks.set(id, { fn, once });
  return id;
}

function registerListener(event: string, callbackId: number): number {
  const eventId = nextEventId++;
  let map = eventListeners.get(event);
  if (!map) {
    map = new Map();
    eventListeners.set(event, map);
  }
  map.set(eventId, callbackId);
  return eventId;
}

function unregisterListener(event: string, eventId: number): void {
  eventListeners.get(event)?.delete(eventId);
}

/** Fan a payload out to every listener subscribed to `name`. Exposed to
 *  the rest of the mock so mutators can push `app-state-changed`. */
function emitEvent(name: string, payload: unknown): void {
  const map = eventListeners.get(name);
  if (!map) return;
  // Snapshot entries first — a once-listener mutates the map mid-loop.
  for (const [eventId, callbackId] of [...map.entries()]) {
    const cb = callbacks.get(callbackId);
    if (!cb) continue;
    try {
      cb.fn({ event: name, id: eventId, payload } as unknown as never);
    } catch (err) {
      console.error(`[dev mock] listener for "${name}" threw:`, err);
    }
    if (cb.once) {
      callbacks.delete(callbackId);
      map.delete(eventId);
    }
  }
}

// ── Terminal PTY output channels ────────────────────────────────────
//
// Each mounted TerminalPane registers a `@tauri-apps/api` `Channel` via
// `attach_pty_output`; live PTY bytes arrive as ordered
// `{ index, message }` frames pushed through that channel's
// `transformCallback` dispatcher (index MUST be sequential from 0 — the
// Channel's internal ordering buffer stalls on a gap). We keep a
// session→channel map so (a) the mount banner and (b) the on-demand
// flood (issue #128) can push through EVERY currently-attached pane,
// tracking `nextIndex` per channel so ordering stays intact across both.

interface MockPtyChannelEntry {
  /** The `@tauri-apps/api` Channel object passed by the frontend. */
  channel: unknown;
  /** Next ordered frame index for this channel (starts at 0 per attach:
   *  a fresh Channel instance has an empty ordering buffer). */
  nextIndex: number;
}

const ptyChannels = new Map<string, MockPtyChannelEntry>();
const ptyRestartTokens = new Map<string, string>();
let nextPtyRestartToken = 0;

function mockRestartToken(sessionId: string): string {
  return ptyRestartTokens.get(sessionId) ?? `initial:${sessionId}`;
}

const MOCK_TERMINAL_BANNER =
  "\r\n  \x1b[2m(mock terminal — no PTY in plain-browser dev; " +
  "run `npm run tauri:dev` for a real shell)\x1b[0m\r\n" +
  "  \x1b[2mtyped lines echo back; `exit [code]` ends the shell\x1b[0m\r\n$ ";

/** Mirror a lifecycle change into the session record, as the backend's
 *  `update_terminal_session_status` does. */
function setMockSessionState(
  sessionId: string,
  state: "ready" | "exited",
  message: string | null,
  exitCode: number | null,
): void {
  const session = appState.terminal_sessions.find((t) => t.session_id === sessionId);
  if (!session) return;
  session.state = state;
  session.last_message = message;
  session.exit_code = exitCode;
}

/** Typed-but-unsubmitted input per session, for the mock line echo. */
const ptyLineBuffers = new Map<string, string>();

/** A stand-in shell: echo what is typed so links and find have text to
 *  work on, and treat `exit [code]` as the shell exiting so the terminal's
 *  exited state and Restart are reachable without a PTY. */
function mockShellInput(sessionId: string, data: string): void {
  const entry = ptyChannels.get(sessionId);
  let line = ptyLineBuffers.get(sessionId) ?? "";
  let echo = "";
  for (const ch of data) {
    if (ch === "\r") {
      echo += "\r\n";
      const exit = /^exit(?:\s+(\d+))?$/.exec(line.trim());
      line = "";
      if (exit) {
        if (entry) ptyChannelPush(entry, echo);
        ptyLineBuffers.delete(sessionId);
        const code = Number(exit[1] ?? 0);
        const message =
          code === 0 ? "Shell exited successfully" : `Shell exited with code ${code}`;
        setMockSessionState(sessionId, "exited", message, code);
        emitEvent("terminal-status", {
          session_id: sessionId,
          restart_token: mockRestartToken(sessionId),
          state: "exited",
          message,
          exit_code: code,
        });
        return;
      }
      echo += "$ ";
    } else if (ch === "\x7f") {
      if (line) echo += "\b \b";
      line = line.slice(0, -1);
    } else if (ch >= " ") {
      line += ch;
      echo += ch;
    }
  }
  ptyLineBuffers.set(sessionId, line);
  if (entry && echo) ptyChannelPush(entry, echo);
}

// ── MCP fixtures (Settings → MCP Servers) ──

/** Discovered server configs across provider scopes. Mirrors
 *  `McpServerConfig` on the Rust side. */
const MOCK_MCP_SERVERS = [
  {
    id: "codemux-self",
    name: "codemux",
    sources: ["codemux"],
    command: "/usr/bin/codemux",
    args: ["mcp"],
    env: {},
    disabled: false,
    transport: "stdio",
    raw: null,
  },
  {
    id: "docs-kb",
    name: "docs-kb",
    sources: ["claudeUser", "openCodeUser"],
    command: "docker",
    args: ["exec", "-i", "docs-kb", "python", "/app/server.py"],
    env: {},
    disabled: false,
    transport: "stdio",
    raw: null,
  },
  {
    id: "code-search",
    name: "code-search",
    sources: ["codexUser"],
    command: "npx",
    args: ["-y", "@acme/code-search-mcp"],
    env: {},
    disabled: false,
    transport: "stdio",
    raw: null,
  },
  {
    id: "issue-tracker",
    name: "issue-tracker",
    sources: ["codexUser"],
    command: "https://mcp.example.com/mcp",
    args: [],
    env: {},
    disabled: false,
    transport: "http",
    raw: null,
  },
  {
    id: "notes-sync",
    name: "notes-sync",
    sources: ["openCodeUser"],
    command: "uvx",
    args: ["notes-sync-mcp", "-y"],
    env: {},
    disabled: false,
    transport: "stdio",
    raw: null,
  },
  {
    id: "repo-lint",
    name: "repo-lint",
    sources: ["claudeProject"],
    command: "node",
    args: ["…"],
    env: {},
    disabled: false,
    transport: "stdio",
    raw: null,
  },
] as const;

/** Live runtime rows keyed to the configs above. Tool counts sum to
 *  86 (> the advisory threshold) so the "many tools" note renders. */
const MOCK_MCP_RUNTIMES: McpServerRuntime[] = [
  {
    id: "codemux-self",
    name: "codemux",
    status: { kind: "running", toolCount: 57 },
    toolsCount: 57,
    errorMessage: null,
    stderrTail: null,
    startedAtMs: 0,
  },
  {
    id: "docs-kb",
    name: "docs-kb",
    status: { kind: "running", toolCount: 12 },
    toolsCount: 12,
    errorMessage: null,
    stderrTail: null,
    startedAtMs: 0,
  },
  {
    id: "code-search",
    name: "code-search",
    status: { kind: "running", toolCount: 9 },
    toolsCount: 9,
    errorMessage: null,
    stderrTail: null,
    startedAtMs: 0,
  },
  {
    id: "issue-tracker",
    name: "issue-tracker",
    status: { kind: "running", toolCount: 8 },
    toolsCount: 8,
    errorMessage: null,
    stderrTail: null,
    startedAtMs: 0,
  },
  {
    id: "notes-sync",
    name: "notes-sync",
    status: { kind: "errored", message: "spawn uvx ENOENT" },
    toolsCount: 0,
    errorMessage: "spawn uvx ENOENT",
    stderrTail: "uvx: command not found",
    startedAtMs: 0,
  },
  {
    // Defined in the project's `.mcp.json`; waits for Settings → Approve.
    id: "repo-lint",
    name: "repo-lint",
    status: {
      kind: "needsApproval",
      fingerprint: "mock-fingerprint",
      summary:
        "node scripts/lint-mcp.js --fix · env LINT_CACHE=.cache/lint · cwd ./tools",
    },
    toolsCount: 0,
    errorMessage: null,
    stderrTail: null,
    startedAtMs: 0,
  },
];

/** Deterministic per-server tool list for the tool modal. */
function mockMcpToolsForServer(id: string) {
  const runtime = MOCK_MCP_RUNTIMES.find((r) => r.id === id);
  const count = runtime?.toolsCount ?? 0;
  return Array.from({ length: count }, (_, i) => ({
    name: `tool_${i + 1}`,
    prefixedName: `mcp__${id === "codemux-self" ? "codemux" : id}__tool_${i + 1}`,
    description: `Sample tool ${i + 1} exposed by ${id}.`,
    inputSchema: { type: "object", properties: {} },
    serverId: id,
  }));
}

/** Push one ordered frame through a tracked PTY channel. Best-effort:
 *  any shape mismatch / stale callback is swallowed so a terminal that
 *  renders differently never breaks boot. Returns whether it landed. */
function ptyChannelPush(entry: MockPtyChannelEntry, message: string): boolean {
  const id = (entry.channel as { id?: number } | undefined)?.id;
  if (typeof id !== "number") return false;
  const cb = callbacks.get(id);
  if (!cb) return false;
  // Consume the frame index only AFTER a successful dispatch: the
  // @tauri-apps/api Channel buffers frames by index and stalls forever on a
  // gap, so burning an index on a frame whose callback threw would wedge
  // every subsequent frame on this channel.
  const frame = { index: entry.nextIndex, message };
  try {
    cb.fn(frame as unknown as never);
    entry.nextIndex++;
    return true;
  } catch {
    return false;
  }
}

// ── Agent chat: per-thread Channel streaming simulator ─────────────
//
// Mirrors the issue #75 backend: a chat pane registers a
// `tauri::ipc::Channel` per thread via `attach_agent_chat_output`,
// and live runtime events — crucially the `content_delta` token
// stream — arrive over that channel only (never the global event
// bus). The mock keeps a thread→channel map and pushes ordered
// `{ index, message }` frames through the channel's
// `transformCallback` dispatcher, exactly like the real IPC layer, so
// the unmodified `@tauri-apps/api` Channel machinery (ordering buffer
// included) runs for real in browser dev.

interface MockChatChannelEntry {
  /** The `@tauri-apps/api` Channel object passed by the frontend. */
  channel: unknown;
  /** Attach generation; detach only removes on match (issue #75). */
  generation: number;
  /** Next ordered frame index for this channel. */
  nextIndex: number;
}

const chatChannels = new Map<string, MockChatChannelEntry>();
let chatChannelGeneration = 0;

/** Monotonic PTY-output attach generation, minted by `attach_pty_output`
 *  so callers get a real token to thread into detach/pause/resume — the
 *  same contract the desktop backend and web-remote dispatch honour. */
let ptyOutputGeneration = 0;

function chatChannelPush(entry: MockChatChannelEntry, payload: unknown): void {
  const id = (entry.channel as { id?: number } | undefined)?.id;
  if (typeof id !== "number") return;
  const cb = callbacks.get(id);
  if (!cb) return;
  try {
    cb.fn({ index: entry.nextIndex++, message: payload } as unknown as never);
  } catch (err) {
    console.error("[dev mock] chat channel push threw:", err);
  }
}

/** Route one runtime event to the thread's attached channel — the
 *  mock twin of `forward_event`'s channel arm. No channel → drop.
 *
 *  `persisted_id` is always null here: the mock's transcripts are
 *  generated, and simulated live events are never appended to them, so
 *  there is no row for them to point at. The frontend treats that as
 *  "ephemeral event" and leaves its cursor where the tail read put it. */
function emitChatEvent(threadId: string, event: unknown): void {
  const entry = chatChannels.get(threadId);
  if (!entry) return;
  chatChannelPush(entry, { thread_id: threadId, event, persisted_id: null });
}

// The turn simulator itself (`streamMockChatReply`) lives in the
// "Agent chat (mocked end-to-end)" section below — it routes every
// frame through `emitChatEvent`, so the channel is the only live
// transport, exactly like the real backend.

// ── Terminal scrollback stores (issue #128) ─────────────────────────
//
// Faithful twin of `src-tauri/src/scrollback.rs`: TWO distinct stores.
//
//   (a) An in-memory CACHE keyed by `session_id`. A TerminalPane puts
//       its serialized buffer here on unmount (`cache_terminal_scrollback`)
//       and removes it on the next mount (`uncache_terminal_scrollback`).
//   (b) A "disk" store keyed by `(workspace_id, pane_id)`. Written
//       directly by `save_terminal_scrollback` (live panes on close) and
//       by `flush_scrollback_cache` DRAINING the cache. Read ONLY by
//       `get_terminal_scrollback` — the cache is never read directly,
//       matching the backend.
//
// Every handler emits a `[mock::scrollback]` console line so the close /
// restore dance is observable end-to-end in a plain browser (this is what
// the issue #128 e2e run asserts on).

/** A "disk" entry: the stored payload plus the epoch-ms save time used
 *  to synthesize `ScrollbackMeta.saved_at` on read (the backend stamps
 *  this at write time in `save_scrollback`). */
interface MockScrollbackDiskEntry {
  payload: ScrollbackPayload;
  savedAt: number;
}

const scrollbackCache = new Map<string, ScrollbackPayload>();
const scrollbackDisk = new Map<string, MockScrollbackDiskEntry>();

const diskKey = (workspaceId: string, paneId: string): string =>
  `${workspaceId}::${paneId}`;

/** First 8 chars of an id — matches the backend log convention and keeps
 *  the observability lines compact but greppable. */
const shortId = (id: string): string => id.slice(0, 8);

/** Approximate byte size for the `bytes=` log fields: the JS (UTF-16)
 *  string length, not an encoded byte count. Terminal payloads are
 *  ASCII-dominant, so length ≈ UTF-8 bytes — and exactness isn't worth a
 *  full O(n) TextEncoder copy of a multi-MB payload on the timed
 *  unmount/switch path these log lines sit on. */
const approxByteLen = (s: string): number => s.length;

/** Last ~40 chars of `data`, JSON-escaped (quotes included) so control
 *  bytes like `\r\n` render as escapes in one greppable token. */
const tailOf = (data: string): string => JSON.stringify(data.slice(-40));

function logScrollback(line: string): void {
  console.info(`[mock::scrollback] ${line}`);
}

/** Build the `ScrollbackRestore` a `get_terminal_scrollback` hit returns:
 *  the stored `data` plus a well-formed `ScrollbackMeta` derived from the
 *  stored payload (mirrors `save_scrollback`'s meta construction). */
/** Write one payload to the "disk" store, stamping the save time — shared
 *  by `save_terminal_scrollback` (live panes on close) and
 *  `flush_scrollback_cache` (cache drain), mirroring the backend's
 *  `save_scrollback`. */
function writeScrollbackDisk(payload: ScrollbackPayload): void {
  scrollbackDisk.set(diskKey(payload.workspace_id, payload.pane_id), {
    payload,
    savedAt: Date.now(),
  });
}

function buildScrollbackRestore(
  entry: MockScrollbackDiskEntry,
): ScrollbackRestore {
  const p = entry.payload;
  const meta: ScrollbackMeta = {
    pane_id: p.pane_id,
    session_id: p.session_id,
    workspace_id: p.workspace_id,
    working_directory: p.working_directory,
    original_command: p.original_command ?? null,
    cols: p.cols,
    rows: p.rows,
    adapter_captures: p.adapter_captures ?? {},
    adapter_id: p.adapter_id ?? null,
    alternate_buffer: p.alternate_buffer ?? false,
    saved_at: entry.savedAt,
  };
  return { data: p.data, meta };
}

// ── Terminal flood + serialize triggers (issue #128) ────────────────
//
// Exposed on `window.__codemuxTerminalMock` for browser-console /
// automation use, and bound to two rare keydown combos below so the
// CLI-driven browser (`codemux browser key-press`, no JS eval) can drive
// them too.

let floodCounter = 0;

/**
 * Emit an OSC 7 "current working directory" sequence into one attached PTY
 * channel — or every attached channel when `sessionId` is omitted.
 *
 * This is how a real shell with integration reports `cd`, so pushing it
 * through the mock's normal output path drives the genuine production
 * handler in `TerminalPane` (parse → store → header hint) rather than
 * poking app state from the side. It's the only way to see the pane
 * header's cwd hint in plain-browser dev, where there is no shell.
 *
 *   window.__codemuxTerminalMock.emitOsc7("/home/zeus/proj/src-tauri")
 */
/** Per-session overrides for `terminal_foreground_jobs` (null = idle). */
const mockForegroundJobs = new Map<string, string | null>();

function setForegroundJob(sessionId: string, job: string | null): void {
  mockForegroundJobs.set(sessionId, job);
}

function emitOsc7(cwd: string, sessionId?: string): void {
  // `ESC ] 7 ; file://<host>/<path> BEL` — the form vte, fish, and
  // kitty's shell integration all emit.
  const seq = `\x1b]7;file://mock${encodeURI(cwd)}\x07`;
  const targets = sessionId ? [sessionId] : [...ptyChannels.keys()];
  for (const id of targets) {
    const entry = ptyChannels.get(id);
    if (entry) ptyChannelPush(entry, seq);
  }
  console.info(`[mock::terminal] osc7 cwd=${cwd} sessions=${targets.length}`);
}

/**
 * Push `lines` numbered lines through EVERY currently-attached PTY output
 * channel, ending with a distinctive `MOCK-FLOOD-END <n>` marker so the
 * e2e run can wait for the tail. Delivered in ~64 KiB chunks, a few
 * chunks per `setTimeout(…, 0)` tick, so the whole flood lands within a
 * couple of seconds without one giant synchronous burst — the real PTY
 * delivers chunked too, and this keeps the serialize path realistic.
 */
function floodTerminals(lines = 150_000): void {
  const sessionIds = [...ptyChannels.keys()];
  const floodId = ++floodCounter;
  const CHUNK_BYTES = 64 * 1024;
  const CHUNKS_PER_TICK = 8;
  let lineNo = 0;
  let totalBytes = 0;

  console.info(
    `[mock::terminal] flood start sessions=${sessionIds.length} lines=${lines} id=${floodId} totalBytes=0`,
  );

  const pushToAll = (chunk: string): void => {
    // Resolve each session's channel entry FRESH on every push: a pane that
    // re-attaches mid-flood registers a NEW entry (nextIndex reset to 0) and
    // must receive the remaining frames plus the MOCK-FLOOD-END marker — a
    // one-shot snapshot of the entries would keep pushing into the detached
    // channel instead.
    for (const sessionId of sessionIds) {
      const entry = ptyChannels.get(sessionId);
      if (entry) ptyChannelPush(entry, chunk);
    }
    // Flood chunks are pure ASCII, so string length IS the byte count.
    totalBytes += chunk.length;
  };

  const tick = (): void => {
    for (let c = 0; c < CHUNKS_PER_TICK; c++) {
      if (lineNo >= lines) {
        // Final distinctive marker closes the flood — one greppable tail.
        pushToAll(`MOCK-FLOOD-END ${floodId}\r\n`);
        console.info(
          `[mock::terminal] flood done sessions=${sessionIds.length} totalBytes=${totalBytes}`,
        );
        return;
      }
      let buf = "";
      while (lineNo < lines && buf.length < CHUNK_BYTES) {
        lineNo++;
        buf += `flood line ${lineNo}\r\n`;
      }
      pushToAll(buf);
    }
    setTimeout(tick, 0);
  };

  // Kick off async so the caller (keydown handler / console) returns
  // immediately and the flood streams across subsequent ticks.
  setTimeout(tick, 0);
}

/**
 * Dispatch the backend's app-close `serialize-terminal-buffers` event
 * (payload `null`, see `src/tauri/events.ts`) to the app's listeners so
 * the close-path serialization dance (`use-scrollback-serializer.ts`)
 * runs live/flushes against the mock stores above.
 */
function emitSerializeBuffers(): void {
  console.info(
    "[mock::terminal] emitSerializeBuffers -> serialize-terminal-buffers",
  );
  emitEvent("serialize-terminal-buffers", null);
}

// ── Static command returns ──────────────────────────────────────────

const FEATURE_FLAGS: FeatureFlags = {
  unstable_browser_automation: false,
  unstable_indexing: false,
  // On in the mock so the seeded agent-chat workspaces render their
  // chat panes: the virtualized long transcript (issue #77) and the
  // per-thread Channel streaming path (issue #75) are both primary
  // dev-iteration surfaces. All chat IPC is mocked below.
  enable_agent_chat: true,
  // On in the mock so the draft surface (chat-home landing + Thread
  // Scope row below the composer) is a primary dev-iteration surface —
  // "New thread"/"New agent" render the draft composer with the
  // location · checkout · from-branch controls instead of eagerly
  // creating a workspace. `?lazy=0` turns it off to reach the legacy
  // full-screen Open Project page (with `?fixture=session-import`).
  enable_lazy_workspace_creation:
    new URLSearchParams(location.search).get("lazy") !== "0",
};

const SYNCED_SETTINGS: UserSettings = {
  appearance: {
    // `?mockTheme=graphite-light` (any theme id) for light-scheme screenshots.
    theme: new URLSearchParams(location.search).get("mockTheme") ?? "system",
    shell_font: null,
    typography_mode: "simple",
    interface_font_family: null,
    interface_font_size: 16,
    conversation_font_family: null,
    conversation_font_size: 14,
    code_font_family: null,
    code_font_size: 13,
    terminal_font_family: null,
    terminal_font_size: 13,
    show_resource_monitor: true,
    // `?mockBackdrop=none` for screenshots without the engraved backdrop.
    backdrop: new URLSearchParams(location.search).get("mockBackdrop") === "none" ? "none" : "titan",
  },
  editor: { default_ide: null },
  terminal: { scrollback_limit: 10_000, cursor_style: "bar" },
  git: { default_base_branch: "main" },
  // One seeded self-hosted mapping so the custom-hosts editor renders a
  // populated row (and its remove affordance) rather than only the empty
  // state under `npm run dev`.
  source_control: {
    // `gitlab.example.com` is where the seeded merge requests live, and
    // declaring it is what lets one of their URLs route to the page —
    // the same path a user takes for a self-hosted instance.
    custom_hosts: { "git.acme.internal": "gitlab", "gitlab.example.com": "gitlab" },
    open_pr_links_in_browser: false,
  },
  keyboard: { shortcuts: {} },
  notifications: { sound_enabled: true, desktop_enabled: true },
  file_tree: { show_hidden_files: false },
  session_restore: {
    enabled: true,
    scrollback_lines: 10_000,
    max_total_mb: 100,
  },
  // Checkpoints ON in the mock so the seeded chat pane exercises the
  // restore affordance (issue #80) without a real backend.
  agent_chat: {
    checkpoints_enabled: true,
    background_browser_desktop_viewport: true,
  },
  browser: { default_viewport: null },
};

const EMPTY_CAPABILITIES: ProviderChatCapabilities = {
  models: [],
  effort_granularity: "per_session",
  effort_label_map: {},
  permission_modes: [],
  default_permission_mode: null,
  permission_granularity: "per_session",
};

const MOCK_SKILL_BODY =
  "Use the repository context to review the requested change and report actionable findings.";

function mockSkill(
  id: string,
  name: string,
  provider: "claude" | "codex" | "opencode",
  scope: "project" | "user" | "system",
) {
  const filePath = `/mock/${provider}/${scope}/${name}/SKILL.md`;
  return {
    id,
    name,
    description: `${provider} ${scope} skill for ${name}`,
    provider,
    scope,
    skillDir: filePath.replace(/\/SKILL\.md$/, ""),
    filePath,
    body: MOCK_SKILL_BODY,
    rawFrontmatter: { name },
    bundledFiles: [],
    compatibility: "compatible",
    compatibilitySignals: [],
    symlinked: false,
    pluginSlug: null,
    provenance: "provider_catalog",
    readable: true,
    sourceEnabled: true,
    projections: (["claude", "codex", "opencode"] as const).map(
      (targetProvider) => ({
        targetProvider,
        availability:
          targetProvider === provider ? "native" : "explicit-portable",
        compatibility: "compatible",
        reasons: [],
        invocation:
          targetProvider === "codex"
            ? "codex-skill-item"
            : targetProvider === provider && provider === "claude"
              ? "native-command"
              : "prompt-prefix",
      }),
    ),
  };
}

const MOCK_SKILL_INVENTORY = {
  skills: [
    mockSkill("mock-claude-review", "review", "claude", "project"),
    mockSkill("mock-codex-review", "review", "codex", "user"),
    mockSkill("mock-opencode-deploy", "deploy", "opencode", "system"),
  ],
  errors: [],
};

// ── Agent chat (mocked end-to-end) ──────────────────────────────────
//
// The seeded `ws-codemux-chat` workspace carries an `agent_chat` pane
// bound to MOCK_CHAT_THREAD_ID. On mount the pane hydrates via
// `agent_chat_list_messages`, which returns a long generated
// transcript replayed through the real reducer — so the virtualized
// MessageList renders real ChatViewItems. `agent_chat_send_turn`
// simulates a streaming reply through the pane's attached per-thread
// Channel (issue #75, `emitChatEvent` above);
// `window.__codemuxChatMock.streamReply()` triggers one on demand for
// scroll/perf testing.

// Synthetic native Codex question fixture: opt in with ?asyncq=1.
const asyncQuestionSeedEnabled = () =>
  new URLSearchParams(location.search).get("asyncq") === "1";
const MOCK_ASYNC_QUESTION = {
  id: "codex:sample:storage",
  target: "sample",
  source_item_id: "storage",
  source_turn_id: "sample-turn",
  text: "I can build the interface while you choose the storage.",
  questions: [
    {
      title: "Which storage should the sample use?",
      options: ["SQLite", "PostgreSQL"],
    },
  ],
};
let asyncQuestionSeeded = false;
let asyncQuestionResolution: import("@/tauri/events").QuestionResolution = {
  status: "pending",
};
let asyncQuestionRevision = 0;
function mockQuestionAttention() {
  return {
    revision: asyncQuestionRevision,
    workspaces:
      asyncQuestionSeedEnabled() &&
      !["answered", "dismissed"].includes(asyncQuestionResolution.status)
        ? { "ws-codemux-chat": 1 }
        : {},
  };
}
function seedAsyncQuestion(threadId: string) {
  if (
    !asyncQuestionSeedEnabled() ||
    asyncQuestionSeeded ||
    threadId !== MOCK_CHAT_THREAD_ID
  )
    return;
  asyncQuestionSeeded = true;
  setTimeout(() => {
    emitChatEvent(threadId, {
      type: "session_state_changed",
      thread_id: threadId,
      status: { status: "running", active_turn: "sample-turn" },
    });
    emitChatEvent(threadId, {
      type: "questions_asked",
      thread_id: threadId,
      question: MOCK_ASYNC_QUESTION,
    });
    emitChatEvent(threadId, {
      type: "content_delta",
      thread_id: threadId,
      turn_id: "sample-turn",
      delta: {
        kind: "text",
        text: "I’m building the settings interface while you choose the storage.",
      },
    });
    emitEvent("agent-chat-question-attention", mockQuestionAttention());
  }, 600);
}

// ── Pending AskUserQuestion seed (`?askq=1`) ────────────────────────
//
// The seeded transcript carries a RESOLVED `user-input` request so the
// reply bubble renders. The composer-docked questionnaire panel needs a
// PENDING one, which a persisted transcript can't provide: cold replay
// expires orphan requests (`finalizeReplay`), so a pending
// `request_opened` has to arrive as a LIVE channel event exactly like
// the real provider sends it. Opt in with `?askq=1` so normal dev flows
// (and every screenshot of the seeded thread) are unaffected.

const MOCK_ASKQ_REQUEST_ID = "seed-user-input-pending";

/** `?askq=1` — seed a pending AskUserQuestion on the main chat thread. */
function askQuestionSeedEnabled(): boolean {
  try {
    return new URLSearchParams(location.search).get("askq") === "1";
  } catch {
    return false;
  }
}

/** One pending seed per page load; re-attaching (pane remount, workspace
 *  switch) must not stack duplicate requests on the same thread. */
let askQuestionSeeded = false;

const MOCK_ASKQ_PAYLOAD = {
  questions: [
    {
      header: "Migration",
      question: "How should the settings store be migrated?",
      multiSelect: false,
      options: [
        {
          label: "Write a versioned migration",
          description: "Bump the schema version and transform on read.",
          preview:
            "// migrations/003_settings.ts\n" +
            "export function up(prev: SettingsV2): SettingsV3 {\n" +
            "  return { ...prev, version: 3, theme: prev.theme ?? 'system' };\n" +
            "}",
        },
        {
          label: "Reset to defaults",
          description: "Drop the old file; users re-pick their preferences.",
        },
        {
          label: "Read both shapes",
          description: "Keep a permissive parser and never migrate on disk.",
        },
      ],
    },
    {
      header: "Rollout",
      question: "Which safeguards should ship with it?",
      multiSelect: true,
      options: [
        {
          label: "Backup the old file",
          description: "Copy to settings.bak before writing.",
        },
        {
          label: "Log every transform",
          description: "One line per migrated key, at info level.",
        },
        {
          label: "Feature-flag the rollout",
          description: "Gate behind CODEMUX_SETTINGS_V3 for one release.",
        },
      ],
    },
  ],
};

/** Push the pending request through the freshly-attached channel. The
 *  small delay lets the pane's cold hydrate settle first, so the live
 *  event merges onto the replayed transcript instead of racing it. */
function seedPendingAskQuestion(threadId: string): void {
  if (askQuestionSeeded || !askQuestionSeedEnabled()) return;
  if (threadId !== MOCK_CHAT_THREAD_ID) return;
  askQuestionSeeded = true;
  setTimeout(() => {
    emitChatEvent(threadId, {
      type: "request_opened",
      thread_id: threadId,
      turn_id: "seed-askq-turn",
      request_id: MOCK_ASKQ_REQUEST_ID,
      request_kind: "user-input",
      payload: MOCK_ASKQ_PAYLOAD,
      tool_use_id: null,
    });
  }, 600);
}

// ── Pending tool approval seed (`?approval=1`) ──────────────────────
//
// Like `?askq=1`, a pending approval has to arrive as a live event:
// replay expires orphan requests. Seeds a running turn parked on a Bash
// approval so the approval card, its "Allow always" rules and the
// composer strip's "Needs approval" row can be inspected.

const MOCK_APPROVAL_REQUEST_ID = "seed-approval-pending";
let approvalSeeded = false;

function approvalSeedEnabled(): boolean {
  try {
    return new URLSearchParams(location.search).get("approval") === "1";
  } catch {
    return false;
  }
}

function seedPendingApproval(threadId: string): void {
  if (approvalSeeded || !approvalSeedEnabled()) return;
  if (threadId !== MOCK_CHAT_THREAD_ID) return;
  approvalSeeded = true;
  const turnId = "seed-approval-turn";
  const toolUseId = "seed-approval-tool";
  setTimeout(() => {
    emitChatEvent(threadId, {
      type: "session_state_changed",
      thread_id: threadId,
      status: { status: "running", active_turn: turnId },
    });
    emitChatEvent(threadId, {
      type: "item_completed",
      thread_id: threadId,
      turn_id: turnId,
      item: {
        kind: "tool_use",
        tool_name: "Bash",
        tool_use_id: toolUseId,
        input: {
          command: "npm run test -- src/lib/settings",
          description: "Run the settings tests",
        },
      },
    });
    emitChatEvent(threadId, {
      type: "request_opened",
      thread_id: threadId,
      turn_id: turnId,
      request_id: MOCK_APPROVAL_REQUEST_ID,
      request_kind: "command",
      payload: {
        tool_name: "Bash",
        tool_input: { command: "npm run test -- src/lib/settings" },
      },
      tool_use_id: toolUseId,
    });
  }, 600);
}

const MOCK_CHAT_MODEL: ChatModelInfo = {
  id: "mock-sonnet",
  label: "Mock Sonnet",
  // Mirrors the resolved-version + blurb the real backend now serves
  // for Claude rows so `npm run dev` visually exercises the picker's
  // description subtitle.
  description: "Sonnet 5 with 1M context · Efficient for routine tasks",
  effort_levels: [],
  default_effort: null,
  prompt_injected_effort_levels: [],
  context_window_options: [],
  supports_adaptive_thinking: false,
  supports_thinking_toggle: false,
  // Mirrors the real Claude backend: fast mode is clamped off (the SDK
  // capability flag is not an entitlement check — silent standard
  // fallback without Extra Usage), so dev never shows the speed picker
  // for Claude rows either.
  supports_fast_mode: false,
  supports_images: false,
  sub_provider: null,
  is_free: false,
};

const CLAUDE_CAPABILITIES: ProviderChatCapabilities = {
  models: [MOCK_CHAT_MODEL],
  effort_granularity: "per_session",
  effort_label_map: {},
  permission_modes: [
    {
      value: "bypassPermissions",
      label: "Full access",
      description: "Run every tool without asking",
      is_default: true,
    },
    {
      value: "default",
      label: "Ask first",
      description: "Prompt before tool use",
      is_default: false,
    },
  ],
  default_permission_mode: "bypassPermissions",
  permission_granularity: "per_session",
};

const CODEX_UTILITY_CAPABILITIES: ProviderChatCapabilities = {
  models: [
    {
      ...MOCK_CHAT_MODEL,
      id: "gpt-5.6-luna",
      label: "GPT-5.6 Luna",
      description: "Fast, inexpensive model for high-volume utility work",
      effort_levels: ["low", "medium", "high"],
      default_effort: "low",
      supports_images: true,
    },
  ],
  effort_granularity: "per_turn",
  effort_label_map: { low: "Low", medium: "Medium", high: "High" },
  permission_modes: [],
  default_permission_mode: "danger-full-access",
  permission_granularity: "per_session",
};

/** Synthetic entitlement fixture for service-tier UI verification. */
const CODEX_SERVICE_TIER_CAPABILITIES: ProviderChatCapabilities = {
  ...CODEX_UTILITY_CAPABILITIES,
  models: [
    {
      ...CODEX_UTILITY_CAPABILITIES.models[0],
      id: "gpt-6-astra",
      label: "GPT-6 Astra",
      description: "Synthetic model with Ultrafast access",
      default_effort: "medium",
      supports_fast_mode: true,
      service_tiers: [
        { value: "priority", label: "Fast", description: "Faster output at a premium usage rate" },
        { value: "ultrafast", label: "Ultrafast", description: "Even faster output at a higher usage rate" },
      ],
    },
    {
      ...CODEX_UTILITY_CAPABILITIES.models[0],
      id: "gpt-6-sol",
      label: "GPT-6 Sol",
      description: "Synthetic model with Fast access",
      supports_fast_mode: true,
      service_tiers: [{ value: "priority", label: "Fast", description: "Faster output at a premium usage rate" }],
    },
  ],
};

/** Mirrors Cursor's ACP `cursor/list_available_models` extension: options
 * are per model, not provider-wide. This keeps browser-dev useful for
 * verifying that controls appear and disappear as the selected row changes. */
const CURSOR_CAPABILITIES: ProviderChatCapabilities = {
  models: [
    {
      ...MOCK_CHAT_MODEL,
      id: "cursor-auto",
      label: "Cursor Auto",
      description: "Dynamically selected by Cursor",
      effort_levels: ["low", "medium", "high", "max"],
      default_effort: "medium",
      context_window_options: [
        {
          value: "200k",
          label: "200K",
          is_default: true,
          context_window_tokens: 200_000,
        },
        {
          value: "1m",
          label: "1M",
          is_default: false,
          context_window_tokens: 1_000_000,
        },
      ],
      supports_fast_mode: true,
      supports_images: true,
    },
    {
      ...MOCK_CHAT_MODEL,
      id: "cursor-small",
      label: "Cursor Small",
      description: "No model-specific options",
      // The real harvest marks every Cursor row image-capable; inheriting
      // the shared mock's `false` made attachments look unsupported.
      supports_images: true,
    },
  ],
  effort_granularity: "per_turn",
  effort_label_map: {
    low: "Low",
    medium: "Medium",
    high: "High",
    max: "Max",
  },
  permission_modes: [
    {
      value: "ask",
      label: "Ask first",
      description: "Ask before commands or edits that need approval.",
      is_default: false,
    },
    {
      value: "agent",
      label: "Full access",
      description: "Allow Cursor Agent to work without approval prompts.",
      is_default: true,
    },
  ],
  default_permission_mode: "agent",
  permission_granularity: "per_turn",
};

/** OpenCode federates upstream providers; `sub_provider` names the one a
 * model routes through, which the composer's model pill reveals on hover. */
const OPENCODE_CAPABILITIES: ProviderChatCapabilities = {
  ...CURSOR_CAPABILITIES,
  models: [
    { ...MOCK_CHAT_MODEL, id: "opencode/mock-flash", label: "Mock-Flash", description: "Fast routed model", sub_provider: "opencode" },
    { ...MOCK_CHAT_MODEL, id: "openrouter/mock-coder", label: "Mock-Coder", description: "Routed coding model", sub_provider: "openrouter" },
  ],
};

/** Grok's ACP catalogue is discovered at runtime. The mock intentionally uses
 * the provider-native `default` sentinel rather than pinning a released Grok
 * model id, while still exercising dynamically advertised effort levels. */
const GROK_CAPABILITIES: ProviderChatCapabilities = {
  models: [
    {
      ...MOCK_CHAT_MODEL,
      id: "default",
      label: "Grok default",
      description: "Selected by the installed Grok CLI",
      effort_levels: ["low", "medium", "high"],
      default_effort: "medium",
      supports_images: true,
    },
  ],
  effort_granularity: "per_turn",
  effort_label_map: { low: "Low", medium: "Medium", high: "High" },
  permission_modes: [
    {
      value: "ask",
      label: "Ask first",
      description: "Ask before commands or edits that need approval.",
      is_default: false,
    },
    {
      value: "agent",
      label: "Full access",
      description: "Allow Grok to work without approval prompts.",
      is_default: true,
    },
  ],
  default_permission_mode: "agent",
  permission_granularity: "per_session",
};

/** Synthetic Antigravity catalogue: models and the thinking level come from
 *  a signed-in `agy acp` session's config options. */
const ANTIGRAVITY_CAPABILITIES: ProviderChatCapabilities = {
  models: [
    {
      ...MOCK_CHAT_MODEL,
      id: "mock-gemini-pro",
      label: "Gemini Pro (mock)",
      description: null,
      effort_levels: ["low", "high"],
      default_effort: "high",
      supports_images: true,
    },
    {
      ...MOCK_CHAT_MODEL,
      id: "mock-gemini-flash",
      label: "Gemini Flash (mock)",
      description: null,
      effort_levels: ["low", "high"],
      default_effort: "high",
      supports_images: true,
    },
  ],
  effort_granularity: "per_turn",
  effort_label_map: { low: "Low", high: "High" },
  permission_modes: GROK_CAPABILITIES.permission_modes.map((mode) =>
    mode.value === "agent"
      ? { ...mode, description: "Allow Antigravity to work without approval prompts." }
      : mode,
  ),
  default_permission_mode: "agent",
  permission_granularity: "per_turn",
};

/** Number of simulated turns in the seeded transcript. Every 5th turn
 * includes an 8-call tool burst (exercises run folding). At 520 turns the
 * derived transcript still has more than 1,100 independently virtualized
 * slots, so fast-scroll and bounded-DOM behavior are visible in devtools. */
const MOCK_CHAT_TURNS = 520;

const ASSISTANT_BODIES = [
  "Short answer: yes — the transcript only mounts the rows that intersect the viewport.",
  "Here's the longer explanation.\n\nThe message list used to render every item with a plain `.map()`, which meant a 5,000-message session mounted 5,000 DOM subtrees. Virtualization replaces that with a window: rows are measured as they appear and recycled as they leave.\n\n- Stable keys keep React row identity\n- `React.memo` still skips untouched rows\n- The tail snap only fires while you're pinned to the bottom",
  "Let me check a few files to confirm the behavior before answering.",
  "```ts\nconst distance = el.scrollHeight - el.scrollTop - el.clientHeight;\npinned = distance <= PIN_THRESHOLD_PX;\n```\n\nThat predicate decides whether the next token snaps the view to the tail or leaves you reading history in peace.",
  "Done. The change keeps the DOM bounded regardless of conversation length, so session-open time and scroll cost stop scaling with history size.\n\nA second paragraph pads this message out so row heights vary — fixed-height assumptions are exactly what dynamic measurement has to absorb.\n\nAnd a third paragraph for good measure, because real assistant turns are rarely uniform.",
];

const mockChatTranscriptCache = new Map<string, string[]>();

// ── Cursor reads + lazy tool results (mirrors commands/agent_chat.rs) ──

/** Same threshold the Rust read path applies. */
const MOCK_LAZY_TOOL_RESULT_THRESHOLD_BYTES = 32 * 1024;
const MOCK_LAZY_TOOL_RESULT_PREVIEW_BYTES = 2 * 1024;

interface MockMessageRow {
  id: number;
  payload: string;
  created_at_ms: number;
}

/** Row id → the UNSHAPED payload, so `agent_chat_get_tool_result` can
 *  serve the full body the list read stubbed out. */
const mockFullPayloadById = new Map<number, string>();
const mockThreadRowCache = new Map<string, MockMessageRow[]>();

const mockDeliveryAcknowledged = new Set<string>();

/** The raw persisted payloads a thread would hold. */
function mockThreadPayloads(threadId: string): string[] {
  if (new URLSearchParams(window.location.search).get("mockScenario") === "native-callers" && threadId === MOCK_CHAT_THREAD_ID) {
    return [
      {type:"user_message",thread_id:threadId,message_id:"native-agent-send",created_by:"agent",creation_source:"provider",sender_thread_id:MOCK_SECOND_CHAT_THREAD_ID,sender_title:"Parser review",input_intent:"turn_start",text:"The parser review is complete. The focused checks passed."},
      {type:"item_completed",thread_id:threadId,turn_id:"native-report",item_id:"native-answer",item:{kind:"assistant_text",text:`I received the report from [the review chat](codemux-chat://v1/${MOCK_SECOND_CHAT_THREAD_ID}). The parser checks passed.\n\nThe [previous chat](codemux-chat://v1/deleted-review-chat) is no longer available.`},subagent_id:null},
      {type:"turn_completed",thread_id:threadId,turn_id:"native-report",status:{kind:"success"},usage:null},
    ].map((message)=>JSON.stringify(message));
  }

  // `?mockScenario=outside-launch`: a chat an outside assistant started with
  // `codemux mcp --client hermes`, then the worker's reply.
  if (new URLSearchParams(window.location.search).get("mockScenario") === "outside-launch" && threadId === MOCK_CHAT_THREAD_ID) {
    return [
      {type:"user_message",thread_id:threadId,message_id:"outside-launch",created_by:"agent",creation_source:"mcp",sender_title:"hermes",input_intent:"turn_start",text:"Run the parser tests and tell me which ones fail."},
      {type:"item_completed",thread_id:threadId,turn_id:"outside-launch-turn",item_id:"outside-launch-answer",item:{kind:"assistant_text",text:"All 42 parser tests pass. The two that failed yesterday were fixed by the Unicode boundary change."},subagent_id:null},
      {type:"turn_completed",thread_id:threadId,turn_id:"outside-launch-turn",status:{kind:"success"},usage:null},
    ].map((message)=>JSON.stringify(message));
  }

  if (new URLSearchParams(window.location.search).get("mockScenario") === "message-provenance" && threadId === MOCK_CHAT_THREAD_ID) {
    return [
      {message_id:"provenance-agent",created_by:"agent",creation_source:"provider",sender_thread_id:MOCK_SECOND_CHAT_THREAD_ID,sender_title:"Parser review",input_intent:"turn_start",text:"Review the parser changes and run the focused checks."},
      {message_id:"provenance-system",created_by:"system",creation_source:"codemux",input_intent:"turn_start",text:"The watched pull request has new review comments."},
      {message_id:"provenance-queue",created_by:"agent",creation_source:"mcp",sender_title:"Previous review agent",input_intent:"queued_turn",text:"Also check the Unicode boundary cases."},
      {message_id:"provenance-steer",created_by:"user",creation_source:"desktop",input_intent:"steer",text:"Keep the fix focused on message delivery.",steered_turn_id:"provenance-turn"},
      {text:'[Codemux: delegated task results]\n<task provider="codex" title="Legacy parser review" status="completed">\n<report>Focused parser checks passed. The result remains available after restart.</report>\n</task>'},
    ].flatMap((message) => [JSON.stringify({type:"user_message",thread_id:threadId,...message}),JSON.stringify({type:"turn_completed",thread_id:threadId,turn_id:"provenance-turn",status:{kind:"success"},usage:null})]);
  }
  const contextScenario = new URLSearchParams(location.search).get("mockScenario");
  if (threadId === MOCK_CHAT_THREAD_ID && (contextScenario === "context-handoff" || contextScenario === "context-handoff-failure")) {
    const overflow = { kind: "error", subtype: "context_exhausted", message: "Input exceeded the context window." };
    return [
      { type: "user_message", thread_id: threadId, text: "Summarize what changed in the parser." },
      { type: "item_completed", thread_id: threadId, turn_id: "prior", item: { kind: "assistant_text", text: "The parser now handles incomplete Unicode characters across chunk boundaries." } },
      { type: "turn_completed", thread_id: threadId, turn_id: "prior", status: { kind: "success" } },
      { type: "user_message", thread_id: threadId, text: "Add that detail to the release notes." },
      { type: "turn_completed", thread_id: threadId, turn_id: "full", status: overflow },
      { type: "context_handoff", thread_id: threadId, failed_turn: "full" },
      ...(contextScenario === "context-handoff"
        ? [
            { type: "item_completed", thread_id: threadId, turn_id: "continued", item: { kind: "assistant_text", text: "I added the Unicode streaming fix to the release notes." } },
            { type: "turn_completed", thread_id: threadId, turn_id: "continued", status: { kind: "success" } },
          ]
        : [{ type: "turn_completed", thread_id: threadId, turn_id: "continued", status: overflow }]),
    ].map((event) => JSON.stringify(event));
  }
  const imported = mockImportedPayloads.get(threadId);
  if (imported) return imported;
  const forked = mockForkPayloads.get(threadId);
  if (forked) return forked;
  const delegated = mockDelegatedChildTranscript(threadId);
  if (delegated) return delegated;
  if ((delegationScenario || workspaceScenario) && threadId === MOCK_CHAT_THREAD_ID) return [];
  // Under a stress fixture the generated threads AND the seeded thread serve
  // the synthetic transcript — hydration cost is one of the things being
  // measured, and the curated 520-turn showcase is not that profile.
  const fixture = getStressFixture();
  if (
    fixture &&
    (threadId.startsWith(STRESS_THREAD_PREFIX) ||
      threadId === MOCK_CHAT_THREAD_ID || threadId === MOCK_SECOND_CHAT_THREAD_ID)
  ) {
    return stressChatTranscript(threadId, fixture);
  }
  if (threadId === MOCK_CHAT_THREAD_ID || threadId === MOCK_SECOND_CHAT_THREAD_ID) return mockChatTranscript(threadId);
  return mockWorkflowTranscript(threadId) ?? [];
}

/** Ids are per-thread here (the real table is global), which is all the
 *  frontend's cursor arithmetic depends on. */
function mockThreadRows(threadId: string): MockMessageRow[] {
  const cached = mockThreadRowCache.get(threadId);
  if (cached) return cached;
  const payloads = mockThreadPayloads(threadId);
  const firstCreatedAt = Date.now() - payloads.length * 725;
  const rows = payloads.map((payload, index) => {
    const id = index + 1;
    mockFullPayloadById.set(id, payload);
    return {
      id,
      payload: mockShapePayload(id, payload),
      created_at_ms: firstCreatedAt + index * 725,
    };
  });
  mockThreadRowCache.set(threadId, rows);
  return rows;
}

/** `mockThreadRows` minus whatever a turn revert cut off the seeded thread —
 *  the view every list read (cursor, tail, backfill, head) shares. */
function mockVisibleThreadRows(threadId: string): MockMessageRow[] {
  const rows = mockThreadRows(threadId);
  if (threadId !== MOCK_CHAT_THREAD_ID || mockChatRevertCutoff === null) {
    return rows;
  }
  const cutoff = mockChatRevertCutoff;
  return rows.filter((row) => row.id <= cutoff);
}

/** Cheap turn-boundary test for the tail read: the `type` is the first key
 *  of a user-turn envelope in the mock, but a regex keeps this agnostic. */
function mockPayloadIsUserMessage(payload: string): boolean {
  return /"type"\s*:\s*"user_message"/.test(payload);
}

/** Mirror of `shape_persisted_payload`: replace an oversized
 *  tool-result body with a stub. Exported so a test can pin the parity
 *  with the Rust twin on shapes the stress fixture never produces.
 *
 *  The named presets spread their payload budget over enough turns that
 *  each individual result lands UNDER the threshold; to exercise the
 *  lazy path in `npm run dev`, ask for few turns and a big budget:
 *  `?fixture={"chatEvents":200,"payloadMb":5}` → ~130 KB per result. */
export function mockShapePayload(rowId: number, payload: string): string {
  if (payload.length <= MOCK_LAZY_TOOL_RESULT_THRESHOLD_BYTES) return payload;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return payload;
  }
  if (value.type !== "item_completed") return payload;
  const item = value.item as Record<string, unknown> | undefined;
  if (!item || item.kind !== "tool_result" || item.content == null)
    return payload;
  const content = item.content;
  const images = toolResultImagePointers(content);
  const serialized = JSON.stringify(content);
  if (serialized.length <= MOCK_LAZY_TOOL_RESULT_THRESHOLD_BYTES)
    return payload;
  const native = typeof content === "object" && content !== null && !Array.isArray(content)
    ? content as Record<string, unknown> : null;
  const isNative = native != null && ["commandExecution", "fileChange", "dynamicToolCall", "mcpToolCall"].includes(String(native.type));
  if (isNative && (typeof native.id !== "string" || new TextEncoder().encode(native.id).length > 256)) return payload;
  const outcome = isNative && typeof native.id === "string" ? {
    __codemux_codex_tool_outcome: {
      tool_use_id: native.id,
      status: toolResultStatus({ kind: "tool_result", tool_use_id: native.id, content, is_error: false }),
    },
  } : {};
  mockFullPayloadById.set(rowId, payload);
  const text = mockStringifyToolContent(images.length ? withoutToolResultImages(content) : content);
  item.content = {
    ...outcome,
    __codemux_lazy_tool_result: {
      row_id: rowId,
      bytes: serialized.length,
      preview: mockTruncateOnCharBoundary(
        text,
        MOCK_LAZY_TOOL_RESULT_PREVIEW_BYTES,
      ),
      line_count: text.split("\n").length,
      has_images: images.length > 0,
      images,
    },
  };
  return JSON.stringify(value);
}

/** Mirror of `stringify_tool_content`: flatten content to the text the
 *  collapsed card renders, joining block entries' `text` fields. Getting
 *  this wrong would hand the mock a preview shaped nothing like the real
 *  one — the point of the mock is to exercise the real shape. */
function mockStringifyToolContent(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((entry) => {
        if (entry == null) return "";
        if (typeof entry === "string") return entry;
        const text = (entry as { text?: unknown }).text;
        return typeof text === "string" ? text : JSON.stringify(entry, null, 2);
      })
      .join("\n");
  }
  const text = (content as { text?: unknown }).text;
  return typeof text === "string" ? text : JSON.stringify(content, null, 2);
}

/** Mirror of `truncate_on_char_boundary`. The Rust cap is UTF-8 BYTES, so
 *  a `String.slice` (UTF-16 code units) would disagree on any non-ASCII
 *  body — and could split a character where Rust never would. */
function mockTruncateOnCharBoundary(text: string, maxBytes: number): string {
  const encoded = new TextEncoder().encode(text);
  if (encoded.length <= maxBytes) return text;
  let end = maxBytes;
  // Walk back off any UTF-8 continuation byte (0b10xxxxxx).
  while (end > 0 && (encoded[end] & 0b1100_0000) === 0b1000_0000) end -= 1;
  return new TextDecoder().decode(encoded.subarray(0, end));
}

/** Generate the persisted-payload list `agent_chat_list_messages`
 *  returns for the seeded thread: the same JSON envelopes the real
 *  backend stores, replayed by the frontend through the pure reducer. */
function mockChatTranscript(threadId = MOCK_CHAT_THREAD_ID): string[] {
  const cached = mockChatTranscriptCache.get(threadId);
  if (cached) return cached;
  const T = threadId;
  const out: string[] = [];
  const push = (envelope: unknown) => out.push(JSON.stringify(envelope));
  for (let i = 0; i < MOCK_CHAT_TURNS; i++) {
    const turnId = `seed-turn-${i + 1}`;
    const isLast = i === MOCK_CHAT_TURNS - 1;
    push({
      type: "user_message",
      thread_id: T,
      client_nonce: `seed-nonce-${i + 1}`,
      text: isLast
        ? "Implement the fix for #57298."
        : `Turn ${i + 1}: how does the virtualized transcript hold up at scale?`,
    });
    if (isLast) {
      // Final turn is a curated showcase: a reasoning block, a tool group
      // card, a diff card and a task summary card, all landing at the tail
      // so they're visible the moment the seeded thread opens (design QA).
      for (const envelope of richChatTurnEnvelopes(T, turnId)) push(envelope);
      // Context-usage snapshot so the composer's context meter renders
      // with the seeded thread (donut ring + popover: % · used/max,
      // total-processed row, compaction note). Same persisted envelope
      // the real backend stores; hydrate replays it through the reducer.
      push({
        type: "context_usage_updated",
        thread_id: T,
        usage: {
          used_tokens: 224_302,
          total_processed_tokens: 3_104_886,
          max_tokens: 1_000_000,
          compacts_automatically: true,
        },
      });
      push({
        type: "turn_completed",
        thread_id: T,
        turn_id: turnId,
        status: { kind: "success" },
        usage: null,
      });
      continue;
    }
    if (i % 5 === 4) {
      // Tool burst — 8 consecutive calls so the run-collapse toggle
      // ("Show 4 earlier tool calls") appears inside one virtual row.
      for (let k = 0; k < 8; k++) {
        const toolUseId = `seed-tu-${i}-${k}`;
        push({
          type: "item_completed",
          thread_id: T,
          turn_id: turnId,
          item: {
            kind: "tool_use",
            tool_name: "Read",
            input: { file_path: `/src/components/chat/file-${i}-${k}.ts` },
            tool_use_id: toolUseId,
          },
        });
        push({
          type: "item_completed",
          thread_id: T,
          turn_id: turnId,
          item: {
            kind: "tool_result",
            tool_use_id: toolUseId,
            content: `// mock contents ${i}-${k}\nexport const value = ${k};`,
            is_error: false,
          },
        });
      }
    }
    push({
      type: "item_completed",
      thread_id: T,
      turn_id: turnId,
      item: {
        kind: "assistant_text",
        // Counter prefix on its own paragraph — inlining it before a
        // body that starts with a ``` fence would break the fence
        // (CommonMark fences must start at the beginning of a line).
        text: `(${i + 1}/${MOCK_CHAT_TURNS})\n\n${ASSISTANT_BODIES[i % ASSISTANT_BODIES.length]}`,
      },
    });
    push({
      type: "turn_completed",
      thread_id: T,
      turn_id: turnId,
      status: { kind: "success" },
      usage: null,
    });
  }
  // A pull-request URL in the transcript, so in-app link routing (5c) is
  // exercisable in browser dev: this one names a seeded pull request in
  // an open project, so clicking it opens the Pull Requests page on that
  // pull request, and shift-clicking still goes to the browser.
  const linkTurnId = "seed-pr-link";
  push({
    type: "user_message",
    thread_id: T,
    client_nonce: "seed-nonce-pr-link",
    text: "Where did the monitoring work land?",
  });
  push({
    type: "item_completed",
    thread_id: T,
    turn_id: linkTurnId,
    item: {
      kind: "assistant_text",
      text: "It shipped as https://github.com/example/codemux/pull/482 — the checks are green there.",
    },
  });
  push({
    type: "turn_completed",
    thread_id: T,
    turn_id: linkTurnId,
    status: { kind: "success" },
    usage: null,
  });

  // Final showcase turn: the subagent work-log fixture — one completed
  // subagent, one still running — so the compact transcript row, panel
  // watch surface, and drill-in all render on open. Landing last keeps it
  // visible the moment the thread hydrates.
  const subTurnId = "seed-subagents";
  push({
    type: "user_message",
    thread_id: T,
    client_nonce: "seed-nonce-subagents",
    text: "Implement clipboard-paste fallback",
    // Seed an attached image on this tail turn so the
    // thumbnail + lightbox render the moment the default seeded thread
    // opens. The persisted envelope shape is `{ path, media_type }`;
    // the mock uses a data URL as the `path` so it renders in a plain
    // browser (no `convertFileSrc`).
    images: [{ path: MOCK_USER_IMAGE_DATA_URL, media_type: "image/png" }],
  });
  for (const envelope of subagentTurnEnvelopes(T, subTurnId)) push(envelope);
  // A resolved AskUserQuestion (`user-input`) so the transcript shows the
  // user's answer echoed back as a reply bubble (design QA for the
  // UserInputAnswer row).
  push({
    type: "request_opened",
    thread_id: T,
    turn_id: subTurnId,
    request_id: "seed-user-input-1",
    request_kind: "user-input",
    payload: {
      questions: [
        {
          header: "Approach",
          question: "How should we handle the clipboard fallback?",
          multiSelect: false,
          options: [
            { label: "Feature-detect and degrade", description: "" },
            { label: "Always use the legacy path", description: "" },
          ],
        },
      ],
    },
    tool_use_id: null,
  });
  push({
    type: "request_resolved",
    thread_id: T,
    request_id: "seed-user-input-1",
    decision: {
      decision: "allow",
      updated_input: {
        questions: [],
        answers: {
          "How should we handle the clipboard fallback?":
            "Feature-detect and degrade",
        },
      },
    },
  });
  push({
    type: "turn_completed",
    thread_id: T,
    turn_id: subTurnId,
    status: { kind: "success" },
    usage: null,
  });

  // `?goal=standing` / `?goal=interrupted` seed a `/goal` turn so the
  // composer strip's goal row renders on open. `interrupted` ends the
  // transcript on a user turn with no completion, which is what quitting
  // mid-turn leaves behind, so hydrate flags the run interrupted.
  const goalSeed = new URLSearchParams(location.search).get("goal");
  if (goalSeed === "standing" || goalSeed === "interrupted") {
    const goalTurnId = "seed-goal";
    push({
      type: "user_message",
      thread_id: T,
      client_nonce: "seed-nonce-goal",
      text: "/goal Migrate the importer to the streaming parser, keep the legacy path behind a flag, and get the importer suite green",
    });
    push({
      type: "item_completed",
      thread_id: T,
      turn_id: goalTurnId,
      item: {
        kind: "assistant_text",
        text: "Goal noted. Starting at the parser boundary.",
      },
    });
    push({
      type: "turn_completed",
      thread_id: T,
      turn_id: goalTurnId,
      status: { kind: "success" },
      usage: null,
    });
    if (goalSeed === "interrupted") {
      push({
        type: "user_message",
        thread_id: T,
        client_nonce: "seed-nonce-goal-interrupted",
        text: "Keep going on the importer.",
      });
    }
  }

  if (new URLSearchParams(location.search).get("platformPlugins") === "demo") {
    const turnId = "seed-plugin-card";
    push({ type: "user_message", thread_id: T, client_nonce: "seed-plugin-card", text: "Review the plugin task proposal." });
    push({ type: "item_completed", thread_id: T, turn_id: turnId, item: {
      kind: "tool_use", tool_name: "mcp__codemux__plugin_invoke", tool_use_id: "seed-plugin-invoke", input: { actionId: "open" },
    } });
    push({ type: "item_completed", thread_id: T, turn_id: turnId, item: {
      kind: "tool_result", tool_use_id: "seed-plugin-invoke", is_error: false,
      content: JSON.stringify({ card: { viewId: "tasks", summary: "Two tasks are ready for your review. No chats have been started.", installationId: "mock-workflow-board", generation: "mock-generation-1", dataOwner: "mock-data-owner", data: { taskCount: 2 } } }),
    } });
    push({ type: "turn_completed", thread_id: T, turn_id: turnId, status: { kind: "success" }, usage: null });
  }

  // `?visual=1` seeds a turn where the agent answers with an `html_render`
  // page, shown inline above its closing reply.
  if (new URLSearchParams(location.search).get("visual") === "1") {
    const visualTurnId = "seed-visual";
    push({
      type: "user_message",
      thread_id: T,
      client_nonce: "seed-nonce-visual",
      text: "Render some insights from last quarter's agent activity as a visualization in the thread",
    });
    push({
      type: "item_completed",
      thread_id: T,
      turn_id: visualTurnId,
      item: {
        kind: "tool_use",
        tool_name: "Bash",
        input: { command: "sqlite3 activity.db < quarterly_turns.sql" },
        tool_use_id: "seed-visual-query",
      },
    });
    push({
      type: "item_completed",
      thread_id: T,
      turn_id: visualTurnId,
      item: {
        kind: "tool_result",
        tool_use_id: "seed-visual-query",
        content: "18412 rows",
        is_error: false,
      },
    });
    push({
      type: "item_completed",
      thread_id: T,
      turn_id: visualTurnId,
      item: {
        kind: "tool_use",
        tool_name: "mcp__codemux__mcp__codemux__html_render",
        input: { title: HTML_RENDER_FIXTURE_TITLE, html: HTML_RENDER_FIXTURE_HTML },
        tool_use_id: "seed-visual-render",
      },
    });
    push({
      type: "item_completed",
      thread_id: T,
      turn_id: visualTurnId,
      item: {
        kind: "tool_result",
        tool_use_id: "seed-visual-render",
        content: "Shown to the reader above your reply.",
        is_error: false,
      },
    });
    push({
      type: "item_completed",
      thread_id: T,
      turn_id: visualTurnId,
      item: {
        kind: "assistant_text",
        text: "The Codex jump lines up with the sandbox release in the week of Aug 24; Claude's share fell by about the same amount, so total volume stayed flat.",
      },
    });
    push({
      type: "turn_completed",
      thread_id: T,
      turn_id: visualTurnId,
      status: { kind: "success" },
      usage: null,
    });
  }

  if (new URLSearchParams(location.search).get("nativeTools") === "1") {
    for (const envelope of codexNativeToolEnvelopes(T, "seed-native-tools")) push(envelope);
  }

  mockChatTranscriptCache.set(threadId, out);
  return out;
}

let mockChatRevertCutoff: number | null = null;
let mockChatCanRestoreRevertedFiles = false;

/** A settled turn's git diff for the mock chat, matching the seeded
 *  traceback fix: the edit the transcript shows, a regression test written
 *  from the shell (which the edit-tool summary cannot see), and a binary
 *  asset, so every file state renders. */
function mockTurnDiff(threadId: string, turnId: string): AgentChatTurnDiff {
  const files: AgentChatTurnDiff["files"] = [
    {
      path: "gateway/run.py",
      old_path: null,
      change: "modified",
      additions: 1,
      deletions: 1,
      binary: false,
      patch: [
        "diff --git a/gateway/run.py b/gateway/run.py",
        "index 3b18e51..a1f0c2d 100644",
        "--- a/gateway/run.py",
        "+++ b/gateway/run.py",
        "@@ -219,7 +219,7 @@ def exception_chain(exc):",
        "     seen = set()",
        "     cur = exc",
        "     while cur is not None and id(cur) not in seen:",
        "         seen.add(id(cur))",
        "         chain.append(cur)",
        "-        cur = cur.__cause__ or cur.__context__",
        '+        cur = getattr(cur, "__cause__", None) or getattr(cur, "__context__", None)',
        "     return chain",
        "",
      ].join("\n"),
      patch_omitted: null,
    },
    {
      path: "tests/test_traceback.py",
      old_path: null,
      change: "modified",
      additions: 9,
      deletions: 0,
      binary: false,
      patch: [
        "diff --git a/tests/test_traceback.py b/tests/test_traceback.py",
        "index 9c2e4b1..5d7a0f3 100644",
        "--- a/tests/test_traceback.py",
        "+++ b/tests/test_traceback.py",
        "@@ -41,3 +41,12 @@ def test_chain_stops_at_cycles():",
        "     chain = exception_chain(err)",
        "     assert len(chain) == 2",
        " ",
        "+",
        "+def test_chain_tolerates_exceptions_without_cause():",
        "+    class Bare:",
        "+        pass",
        "+",
        "+    err = Bare()",
        "+    chain = exception_chain(err)",
        "+    assert chain == [err]",
        "+",
        "",
      ].join("\n"),
      patch_omitted: null,
    },
    {
      path: "docs/assets/traceback-chain.png",
      old_path: null,
      change: "added",
      additions: 0,
      deletions: 0,
      binary: true,
      patch: null,
      patch_omitted: "binary",
    },
  ];
  return {
    thread_id: threadId,
    turn_id: turnId,
    status: "ready",
    repo_root: `${MOCK_HOME_DIR}/projects/codemux`,
    before_commit: "4f1c2a9e8b7d6c5b4a3928170615f4e3d2c1b0a9",
    after_commit: "9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3",
    files,
    files_changed: files.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    truncated: false,
  };
}

function mockTailTurnCheckpoint() {
  const clientNonce = "seed-nonce-subagents";
  const userIndex = mockChatTranscript().findIndex((payload) => {
    const parsed = JSON.parse(payload) as {
      type?: string;
      client_nonce?: string;
    };
    return parsed.type === "user_message" && parsed.client_nonce === clientNonce;
  });
  if (userIndex < 0 || mockChatRevertCutoff !== null) return null;
  return {
    thread_id: MOCK_CHAT_THREAD_ID,
    workspace_id: "ws-codemux-chat",
    repo_path: `${MOCK_HOME_DIR}/projects/codemux`,
    turn_index: MOCK_CHAT_TURNS + 1,
    client_nonce: clientNonce,
    // Rows are one-based, while userIndex is zero-based: the previous row's
    // id is therefore exactly userIndex.
    transcript_cutoff_id: userIndex,
    ref_name: `refs/codemux/checkpoints/${MOCK_CHAT_THREAD_ID}/turn/${MOCK_CHAT_TURNS + 1}`,
    snapshot_commit: "b1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
    head_commit: "1234567890abcdef1234567890abcdef12345678",
    branch: "main",
    created_at: "2026-08-10 10:00:00",
  };
}

// ── /workflow orchestration demo threads ────────────────────────────
//
// Three separate seeded threads — one per lifecycle stage of the
// "Audit route auth" `/workflow` run (design fixture
// `.design/workflow-orchestration.dc.html`) — so pending-approval,
// mid-run, and finished are each directly reachable from their own
// workspace instead of requiring a live interaction to advance between
// states. `agent_chat_list_messages` replays the same persisted-payload
// path as the main seeded thread (`mockChatTranscript` above): JSON
// envelopes through the real reducer via `replayPayloads`.
const WORKFLOW_THREAD_BUILDERS: Record<string, () => unknown[]> = {
  [MOCK_WORKFLOW_APPROVAL_THREAD_ID]: () =>
    workflowApprovalEnvelopes(MOCK_WORKFLOW_APPROVAL_THREAD_ID),
  [MOCK_WORKFLOW_RUNNING_THREAD_ID]: () =>
    workflowRunningEnvelopes(MOCK_WORKFLOW_RUNNING_THREAD_ID),
  [MOCK_WORKFLOW_COMPLETE_THREAD_ID]: () =>
    workflowCompleteEnvelopes(MOCK_WORKFLOW_COMPLETE_THREAD_ID),
  // Not a workflow, but it rides the same seeded-thread machinery: a
  // finished turn plus a live watch loop, so the pane settles to the calm
  // `monitoring` status and the composer strip's monitoring row is reachable.
  [MOCK_MONITORING_THREAD_ID]: () =>
    monitoringEnvelopes(MOCK_MONITORING_THREAD_ID),
  // A run stopped on a usage limit with the automatic resume armed, so the
  // composer strip's usage row and the transcript record are reachable.
  [MOCK_USAGE_LIMIT_THREAD_ID]: () =>
    usageLimitEnvelopes(MOCK_USAGE_LIMIT_THREAD_ID),
  // A run the app quit mid-turn, resumed on its own at the next launch.
  [MOCK_RESTART_RESUME_THREAD_ID]: () =>
    restartResumeEnvelopes(MOCK_RESTART_RESUME_THREAD_ID),
  // A finished turn whose agent called `suggest_tasks`, with one task
  // started (working in its own worktree), so the suggestions card shows.
  [MOCK_SUGGESTED_TASKS_THREAD_ID]: () =>
    suggestedTasksEnvelopes(MOCK_SUGGESTED_TASKS_THREAD_ID),
};

const workflowTranscriptCache = new Map<string, string[]>();

/** `agent_chat_list_messages` payload for a workflow-demo thread, or
 *  `null` when `threadId` isn't one of the three seeded above. */
function mockWorkflowTranscript(threadId: string): string[] | null {
  const builder = WORKFLOW_THREAD_BUILDERS[threadId];
  if (!builder) return null;
  let cached = workflowTranscriptCache.get(threadId);
  if (!cached) {
    cached = builder().map((e) => JSON.stringify(e));
    workflowTranscriptCache.set(threadId, cached);
  }
  return cached;
}

/** `workspace_id` + `cwd` for each workflow-demo thread — keeps
 *  `agent_chat_list_sessions` / `agent_chat_get_session` in sync with
 *  the panes/worktree paths seeded in `mock-fixtures.ts`. */
const WORKFLOW_THREAD_WORKSPACE: Record<
  string,
  { workspaceId: string; cwd: string; title?: string }
> = {
  [MOCK_WORKFLOW_APPROVAL_THREAD_ID]: {
    workspaceId: "ws-codemux-workflow-approval",
    cwd: `${MOCK_HOME_DIR}/.codemux/worktrees/codemux/demo-workflow-approval`,
  },
  [MOCK_WORKFLOW_RUNNING_THREAD_ID]: {
    workspaceId: "ws-codemux-workflow-running",
    cwd: `${MOCK_HOME_DIR}/.codemux/worktrees/codemux/demo-workflow-running`,
  },
  [MOCK_WORKFLOW_COMPLETE_THREAD_ID]: {
    workspaceId: "ws-codemux-workflow-complete",
    cwd: `${MOCK_HOME_DIR}/.codemux/worktrees/codemux/demo-workflow-complete`,
  },
  [MOCK_MONITORING_THREAD_ID]: {
    workspaceId: "ws-codemux-monitoring",
    cwd: `${MOCK_HOME_DIR}/.codemux/worktrees/codemux/demo-monitoring`,
  },
  [MOCK_USAGE_LIMIT_THREAD_ID]: {
    workspaceId: "ws-codemux-usage-limit",
    cwd: `${MOCK_HOME_DIR}/.codemux/worktrees/codemux/demo-usage-limit`,
    title: "Port the importer",
  },
  [MOCK_RESTART_RESUME_THREAD_ID]: {
    workspaceId: "ws-codemux-restart-resume",
    cwd: `${MOCK_HOME_DIR}/.codemux/worktrees/codemux/demo-restart-resume`,
    title: "Split the settings page",
  },
  [MOCK_SUGGESTED_TASKS_THREAD_ID]: {
    workspaceId: "ws-codemux-suggested-tasks",
    cwd: `${MOCK_HOME_DIR}/.codemux/worktrees/codemux/demo-suggested-tasks`,
    title: "Fix the token refresh race",
  },
};

// ── Suggested follow-up tasks (`follow_up_*`) ──
//
// Started suggestions per parent thread, seeded with the demo's one started
// task. Start appends a row and plays the backend's card row; Merge all
// marks finished rows merged.
const mockFollowUpRows = new Map<string, Array<Record<string, unknown>>>([
  [MOCK_SUGGESTED_TASKS_THREAD_ID, suggestedTasksFollowUpRows() as Array<Record<string, unknown>>],
]);

function mockFollowUpStart(a: Record<string, unknown>): unknown {
  const parent = String(a.parentThreadId ?? "");
  const toolCallId = String(a.toolCallId ?? "");
  const index = Number(a.index ?? 0);
  const provider = String(a.provider ?? "claude");
  const rows = mockFollowUpRows.get(parent) ?? [];
  if (rows.some((row) => row.tool_call_id === toolCallId && row.index === index)) {
    throw new Error("This task was already started.");
  }
  const child = `thread-mock-follow-up-${Date.now()}`;
  const branch = `suggested-task-${index + 1}`;
  const title = `Suggested task ${index + 1}`;
  rows.push({
    child_thread_id: child,
    parent_thread_id: parent,
    tool_call_id: toolCallId,
    index,
    workspace_id: "",
    parent_workspace_id: "",
    repo_path: "",
    worktree_path: "",
    branch,
    base_sha: "0".repeat(40),
    provider,
    title,
    outcome: "running",
    additions: null,
    deletions: null,
    commits: null,
    uncommitted: null,
    merged: false,
    created_at_ms: Date.now(),
  });
  mockFollowUpRows.set(parent, rows);
  emitEvent("follow-up-changed", { parent_thread_id: parent });
  const label = provider === "codex" ? "Codex" : provider === "claude" ? "Claude" : provider;
  emitChatEvent(parent, {
    type: "subagent_updated",
    thread_id: parent,
    subagent: {
      subagent_id: `delegate:${child}`,
      parent_item_id: `${toolCallId}#${index}`,
      name: label,
      agent_type: provider,
      task_kind: "agent",
      model: a.model ?? null,
      effort: a.effort ?? null,
      status: "running",
      activity: "Working in its workspace",
      provider_ref: child,
    },
  });
  return { child_thread_id: child, workspace_id: "", branch };
}

function mockFollowUpMergeAll(a: Record<string, unknown>): unknown {
  const parent = String(a.parentThreadId ?? "");
  const rows = mockFollowUpRows.get(parent) ?? [];
  const ready = rows.filter((row) => row.outcome === "completed" && !row.merged);
  if (ready.length === 0) throw new Error("No finished tasks left to merge.");
  for (const row of ready) row.merged = true;
  emitEvent("follow-up-changed", { parent_thread_id: parent });
  return {
    target_branch: "fix/token-refresh-race",
    merged: ready.map((row) => ({
      child_thread_id: row.child_thread_id,
      title: row.title,
      branch: row.branch,
    })),
    skipped: rows
      .filter((row) => row.outcome === "running")
      .map((row) => ({
        child_thread_id: row.child_thread_id,
        title: row.title,
        branch: row.branch,
        reason: "Still running.",
      })),
    conflict: null,
    stopped: null,
  };
}

function mockWorkflowSessionRecord(threadId: string): unknown | null {
  const loc = WORKFLOW_THREAD_WORKSPACE[threadId];
  if (!loc) return null;
  return {
    thread_id: threadId,
    sdk_session_id: `sdk-${threadId}`,
    workspace_id: loc.workspaceId,
    cwd: loc.cwd,
    provider: "claude",
    title: loc.title ?? "Audit route auth",
    created_at: new Date().toISOString(),
    last_active_at: new Date().toISOString(),
    model: "claude-opus-4-8",
    effort: null,
    context_window: null,
    permission_mode: "bypassPermissions",
  };
}

let mockChatTurnSeq = 0;
let mockQueuedSeq = 0;

// Follow-up queueing: track which threads have a turn in flight and the
// FIFO follow-up queue behind each, so `agent_chat_send_turn` can mirror
// the real backend (queue-while-busy) and drain on completion.
const chatActiveTurns = new Map<string, string>([
  // The started suggestion's chat is seeded mid-turn (its pane reads
  // `working`), so its liveness probe must agree.
  [MOCK_SUGGESTED_CHILD_THREAD_ID, "seeded-suggested-child-turn"],
]);
interface MockQueuedTurn {
  queuedId: string;
  text: string;
  clientNonce: string | null;
}
const chatQueues = new Map<string, MockQueuedTurn[]>();
// The saved queue: turns queued before a simulated restart, which no
// provider holds. Seeded on the second chat so its pane shows a restore.
const mockSavedQueues = new Map<string, MockQueuedTurn[]>([
  [
    MOCK_SECOND_CHAT_THREAD_ID,
    [
      {
        queuedId: "mock-saved-1",
        text: "After the refactor lands, run the full test suite and summarize any failures.",
        clientNonce: "mock-saved-nonce-1",
      },
      {
        queuedId: "mock-saved-2",
        text: "Then update the changelog entry for the queue work.",
        clientNonce: "mock-saved-nonce-2",
      },
    ],
  ],
]);

/** Move `id` to just before `before` (or last), mirroring the backend. */
function moveMockQueued(q: MockQueuedTurn[], id: string, before: string | null): boolean {
  const from = q.findIndex((e) => e.queuedId === id);
  if (from < 0) return false;
  if (before === id) return true;
  const [item] = q.splice(from, 1);
  const to = before === null ? q.length : q.findIndex((e) => e.queuedId === before);
  q.splice(to < 0 ? from : to, 0, item);
  return true;
}
// The active streaming turn's interval id per thread, so a soft interrupt
// (stop button / "Send now" steer) can end the turn early — mirroring the
// real backend's `interrupt`, which preserves the session and transcript.
const chatTurnTimers = new Map<string, number>();

/** Pop the next queued follow-up (if any) and dispatch it, mirroring the
 *  provider's drain-on-completion. */
function drainChatQueue(threadId: string): void {
  const q = chatQueues.get(threadId);
  if (!q || q.length === 0) return;
  const next = q.shift() as MockQueuedTurn;
  const turnId = streamMockChatReply(threadId);
  emitChatEvent(threadId, {
    type: "queued_turn_dispatched",
    thread_id: threadId,
    queued_id: next.queuedId,
    turn_id: turnId,
    text: next.text,
  });
}

/** Soft-interrupt the active streaming turn, mirroring the real Claude
 *  `interrupt`: stop the stream and flip the session back to `ready`
 *  WITHOUT discarding anything already emitted. Returns `true` when a turn
 *  was actually running. Does NOT drain — the caller decides what to
 *  dispatch next. */
function interruptMockChatTurn(threadId: string): boolean {
  if (!chatActiveTurns.has(threadId)) return false;
  const timer = chatTurnTimers.get(threadId);
  if (timer !== undefined) {
    window.clearInterval(timer);
    chatTurnTimers.delete(threadId);
  }
  chatActiveTurns.delete(threadId);
  emitChatEvent(threadId, {
    type: "session_state_changed",
    thread_id: threadId,
    status: { status: "ready" },
  });
  return true;
}

/** Simulate a streaming assistant reply on the real event channel.
 *  Returns the turn id immediately; deltas tick on an interval so
 *  stick-to-bottom / scroll-up-freedom can be observed live.
 *
 *  Delivery is the per-thread Channel registered via
 *  `attach_agent_chat_output` (issue #75) — the global event bus
 *  carries no thread-scoped chat traffic anymore, matching the real
 *  backend's `forward_event` routing. */
function streamMockChatReply(
  threadId: string,
  opts: { tokens?: number; intervalMs?: number; emptyGapTicks?: number } = {},
): string {
  const turnId = `live-turn-${++mockChatTurnSeq}`;
  const tokens = Math.max(1, opts.tokens ?? 120);
  const intervalMs = Math.max(5, opts.intervalMs ?? 40);
  // `emptyGapTicks` reproduces the real partial-message stream shape from
  // issue #155: after the tool run, the provider opens the text content
  // block with an EMPTY first delta, then goes silent for a while before
  // prose streams. Used to visually verify the transcript never reads
  // finished-and-empty during that gap. 0 (default) keeps the old shape.
  let gapTicksLeft = Math.max(0, opts.emptyGapTicks ?? 0);
  let emptyDeltaSent = false;
  const send = (event: unknown) => emitChatEvent(threadId, event);

  chatActiveTurns.set(threadId, turnId);
  send({
    type: "session_state_changed",
    thread_id: threadId,
    status: { status: "running", active_turn: turnId },
  });

  // A short live thinking segment precedes the text tokens: thinking
  // deltas stream first (Reasoning block header shimmers "Thinking…"),
  // then an assistant_thinking completion seals the block before prose
  // begins.
  const THINKING_CHUNKS = [
    "Let me look at what the user is asking ",
    "and figure out the cleanest approach ",
    "before I start writing any code.",
  ];
  // A run of reasoning + tool calls between thinking and prose: this is
  // what folds into the live "Working" Activity block. Each step is
  // emitted as a `tool_use` (goes `running`) then, on the next tick, a
  // `tool_result` (settles) — so a single tool is briefly running and the
  // block stays "Working" for the whole run. Kept out of the persisted
  // seed so it only appears on an on-demand stream.
  const TOOL_STEPS: Array<{
    tool_name: string;
    input: unknown;
    content: string;
  }> = [
    {
      tool_name: "Read",
      input: {
        file_path: "src-tauri/src/terminal/mod.rs",
        offset: 1450,
        limit: 62,
      },
      content:
        "fn spawn_pty(&self) -> Result<Pty> {\n    let mut cmd = CommandBuilder::new(&shell);\n    cmd.envs(std::env::vars());\n    // ... env assembled from the process only\n}",
    },
    {
      tool_name: "Grep",
      input: { pattern: "fn workspace_pty_env", path: "src-tauri/src" },
      content:
        "src-tauri/src/workspace.rs:88:    pub fn workspace_pty_env(&self) -> Vec<(String, String)> {\n src-tauri/src/workspace.rs:140:    // exposed but never called at spawn time",
    },
    {
      tool_name: "Read",
      input: { file_path: "src-tauri/src/workspace.rs", offset: 88, limit: 52 },
      content:
        "pub fn workspace_pty_env(&self) -> Vec<(String, String)> {\n    self.env.iter().map(|(k, v)| (k.clone(), v.clone())).collect()\n}",
    },
    {
      tool_name: "Edit",
      input: {
        file_path: "src-tauri/src/terminal/mod.rs",
        old_string: "    cmd.envs(std::env::vars());",
        new_string:
          "    cmd.envs(std::env::vars());\n    cmd.envs(workspace.pty_env());",
      },
      content: "Applied edit to src-tauri/src/terminal/mod.rs",
    },
    {
      tool_name: "Bash",
      input: { command: "cargo check -p codemux" },
      content:
        "    Checking codemux v0.10.0\n    Finished dev [unoptimized] target(s) in 4.12s",
    },
  ];
  let phase: "thinking" | "tools" | "text" = "thinking";
  let thinkIdx = 0;
  let thinkingText = "";
  let toolIdx = 0;
  let toolSubphase: "use" | "result" = "use";
  let emitted = 0;
  let fullText = "";
  const timer = window.setInterval(() => {
    if (phase === "thinking") {
      const chunk = THINKING_CHUNKS[thinkIdx];
      thinkingText += chunk;
      send({
        type: "content_delta",
        thread_id: threadId,
        turn_id: turnId,
        delta: { kind: "thinking", text: chunk },
      });
      thinkIdx += 1;
      if (thinkIdx >= THINKING_CHUNKS.length) {
        send({
          type: "item_completed",
          thread_id: threadId,
          turn_id: turnId,
          item: { kind: "assistant_thinking", text: thinkingText },
        });
        phase = "tools";
      }
      return;
    }
    if (phase === "tools") {
      const step = TOOL_STEPS[toolIdx];
      const toolUseId = `${turnId}-tool-${toolIdx}`;
      if (toolSubphase === "use") {
        send({
          type: "item_completed",
          thread_id: threadId,
          turn_id: turnId,
          item: {
            kind: "tool_use",
            tool_name: step.tool_name,
            tool_use_id: toolUseId,
            input: step.input,
          },
        });
        toolSubphase = "result";
        return;
      }
      send({
        type: "item_completed",
        thread_id: threadId,
        turn_id: turnId,
        item: {
          kind: "tool_result",
          tool_use_id: toolUseId,
          content: step.content,
          is_error: false,
        },
      });
      toolIdx += 1;
      toolSubphase = "use";
      if (toolIdx >= TOOL_STEPS.length) phase = "text";
      return;
    }
    if (!emptyDeltaSent && gapTicksLeft > 0) {
      emptyDeltaSent = true;
      send({
        type: "content_delta",
        thread_id: threadId,
        turn_id: turnId,
        delta: { kind: "text", text: "" },
      });
      return;
    }
    if (gapTicksLeft > 0) {
      gapTicksLeft -= 1;
      return;
    }
    emitted += 1;
    const chunk =
      emitted % 12 === 0 ? `token ${emitted}.\n\n` : `token ${emitted} `;
    fullText += chunk;
    send({
      type: "content_delta",
      thread_id: threadId,
      turn_id: turnId,
      delta: { kind: "text", text: chunk },
    });
    if (emitted >= tokens) {
      window.clearInterval(timer);
      send({
        type: "item_completed",
        thread_id: threadId,
        turn_id: turnId,
        item: { kind: "assistant_text", text: fullText },
      });
      send({
        type: "turn_completed",
        thread_id: threadId,
        turn_id: turnId,
        status: { kind: "success" },
        usage: null,
      });
      send({
        type: "session_state_changed",
        thread_id: threadId,
        status: { status: "ready" },
      });
      // Turn done — drain the next queued follow-up (FIFO).
      chatActiveTurns.delete(threadId);
      chatTurnTimers.delete(threadId);
      drainChatQueue(threadId);
    }
  }, intervalMs);
  chatTurnTimers.set(threadId, timer);
  return turnId;
}

/** Live-stream a full two-subagent lifecycle over the real per-thread
 *  Channel for visual dev: the orchestrator spawns "Explore" and
 *  "Implement", both work through a few tool calls, then finish. Drives
 *  the orchestration card, the running pill, the shimmer activity lines,
 *  and (if entered) the drill-in — all from live `subagent_updated` +
 *  `subagent_id`-tagged events, exactly like the real adapter.
 *
 *  `window.__codemuxChatMock.streamSubagents()` triggers it on demand. */
function streamMockSubagents(
  threadId: string,
  opts: { intervalMs?: number } = {},
): string {
  const turnId = `live-subagents-${++mockChatTurnSeq}`;
  const intervalMs = Math.max(60, opts.intervalMs ?? 550);
  const send = (event: unknown) => emitChatEvent(threadId, event);
  const snap = (subagent: Record<string, unknown>) =>
    send({ type: "subagent_updated", thread_id: threadId, subagent });
  const item = (subagentId: string, it: Record<string, unknown>) =>
    send({
      type: "item_completed",
      thread_id: threadId,
      turn_id: turnId,
      subagent_id: subagentId,
      item: it,
    });
  const toolUse = (
    subagentId: string,
    id: string,
    toolName: string,
    input: Record<string, unknown>,
  ) =>
    item(subagentId, {
      kind: "tool_use",
      tool_name: toolName,
      tool_use_id: id,
      input,
    });
  const toolResult = (subagentId: string, id: string, content: string) =>
    item(subagentId, {
      kind: "tool_result",
      tool_use_id: id,
      content,
      is_error: false,
    });

  // Scripted timeline — one frame per tick so the lifecycle is watchable.
  const frames: Array<() => void> = [
    () =>
      send({
        type: "session_state_changed",
        thread_id: threadId,
        status: { status: "running", active_turn: turnId },
      }),
    () =>
      send({
        type: "item_completed",
        thread_id: threadId,
        turn_id: turnId,
        item: {
          kind: "assistant_text",
          text: "Delegating to two subagents so exploration and implementation run in parallel.",
        },
      }),
    () =>
      snap({
        subagent_id: "explore",
        name: "Explore",
        agent_type: "explore",
        model: "sonnet · high",
        status: "running",
      }),
    () =>
      snap({
        subagent_id: "build",
        name: "Implement",
        agent_type: "implement",
        model: "opus · xhigh",
        status: "running",
      }),
    () =>
      toolUse("explore", "ex-1", "Grep", {
        pattern: "handlePaste",
        path: "src",
      }),
    () => toolResult("explore", "ex-1", "7 matches"),
    () =>
      snap({
        subagent_id: "explore",
        activity: "mapping the paste handler call graph…",
      }),
    () =>
      toolUse("build", "b-1", "Edit", {
      file_path: "src-tauri/src/clipboard.rs",
      old_string: "",
      new_string: "pub fn read_image() {}\n",
    }),
    () => toolResult("build", "b-1", "Applied edit"),
    () =>
      toolUse("explore", "ex-2", "Read", {
        file_path: "src/components/chat/Composer.tsx",
      }),
    () => toolResult("explore", "ex-2", "// Composer.tsx\n"),
    () =>
      snap({
        subagent_id: "explore",
        status: "completed",
        result_text: "Mapped the paste path · 2 files inspected",
        tool_use_count: 2,
        duration_ms: 12000,
      }),
    () =>
      toolUse("build", "b-2", "Bash", {
        command: "cargo test clipboard_fallback",
      }),
    () => toolResult("build", "b-2", "test result: ok. 1 passed"),
    () =>
      snap({
        subagent_id: "build",
        status: "completed",
        result_text: "Done · clipboard fallback landed, tests pass",
        tool_use_count: 4,
        duration_ms: 21000,
      }),
    () =>
      send({
        type: "item_completed",
        thread_id: threadId,
        turn_id: turnId,
        item: {
          kind: "assistant_text",
          text: "Both subagents reported back — clipboard paste fallback is implemented and verified.",
        },
      }),
    () =>
      send({
        type: "turn_completed",
        thread_id: threadId,
        turn_id: turnId,
        status: { kind: "success" },
        usage: null,
      }),
    () =>
      send({
        type: "session_state_changed",
        thread_id: threadId,
        status: { status: "ready" },
      }),
  ];

  let i = 0;
  const timer = window.setInterval(() => {
    const frame = frames[i++];
    if (frame) frame();
    if (i >= frames.length) window.clearInterval(timer);
  }, intervalMs);
  return turnId;
}

/** A long uninterrupted stretch of mechanical work: tool bursts separated by
 *  subagent spawns, a background browser opening mid-turn, then a long
 *  running command held for `holdMs` so the live work log can be inspected.
 *  A prompt containing "work log" triggers it. */
function streamMockWorkLog(
  threadId: string = MOCK_CHAT_THREAD_ID,
  opts: { intervalMs?: number; holdMs?: number } = {},
): string {
  const turnId = `live-worklog-${++mockChatTurnSeq}`;
  const intervalMs = Math.max(40, opts.intervalMs ?? 160);
  const holdMs = Math.max(0, opts.holdMs ?? 90_000);
  const send = (event: unknown) => emitChatEvent(threadId, event);
  let toolSeq = 0;
  const frames: Array<() => void> = [];
  const tools = (steps: Array<[string, Record<string, unknown>, string]>) => {
    for (const [toolName, input, content] of steps) {
      const toolUseId = `${turnId}-tool-${toolSeq++}`;
      frames.push(() =>
        send({
          type: "item_completed",
          thread_id: threadId,
          turn_id: turnId,
          item: { kind: "tool_use", tool_name: toolName, tool_use_id: toolUseId, input },
        }),
      );
      frames.push(() =>
        send({
          type: "item_completed",
          thread_id: threadId,
          turn_id: turnId,
          item: { kind: "tool_result", tool_use_id: toolUseId, content, is_error: false },
        }),
      );
    }
  };
  const subagents = (
    wave: Array<{ id: string; name: string; tools: number; ms: number }>,
  ) => {
    for (const sub of wave) {
      frames.push(() =>
        send({
          type: "subagent_updated",
          thread_id: threadId,
          subagent: { subagent_id: sub.id, name: sub.name, agent_type: "general-purpose", status: "running" },
        }),
      );
    }
    for (const sub of wave) {
      frames.push(() =>
        send({
          type: "subagent_updated",
          thread_id: threadId,
          subagent: {
            subagent_id: sub.id,
            status: "completed",
            result_text: `${sub.name} finished`,
            tool_use_count: sub.tools,
            duration_ms: sub.ms,
          },
        }),
      );
    }
  };
  const bash = (command: string, out = "ok"): [string, Record<string, unknown>, string] =>
    ["Bash", { command }, out];
  const read = (file_path: string): [string, Record<string, unknown>, string] =>
    ["Read", { file_path }, "// contents"];

  frames.push(() =>
    send({
      type: "session_state_changed",
      thread_id: threadId,
      status: { status: "running", active_turn: turnId },
    }),
  );
  tools([
    read("src/components/layout/sidebar-inbox-card.tsx"),
    ["Grep", { pattern: "unread", path: "src/components/layout" }, "sidebar-inbox-card.tsx:42: unread"],
    ["Edit", { file_path: "src/components/layout/sidebar-inbox-card.tsx", old_string: "dot", new_string: "" }, "Applied edit"],
    bash("npm run check"),
    // Long enough to trim, so the step's "Show all N lines" footer shows.
    bash(
      "npm run test -- src/components/layout/sidebar-inbox-card.test.tsx",
      [
        " RUN  v3.2.6 /home/zeus/Projects/codemux",
        ...Array.from(
          { length: 20 },
          (_, i) => ` ✓ sidebar-inbox-card > case ${i + 1} ${2 + (i % 5)}ms`,
        ),
        " Test Files  1 passed (1)",
        "      Tests  20 passed (20)",
      ].join("\n"),
    ),
  ]);
  subagents([
    { id: `${turnId}-review`, name: "review diff", tools: 6, ms: 22_000 },
    { id: `${turnId}-verify`, name: "verify tests", tools: 4, ms: 18_000 },
  ]);
  tools([
    read("src/components/layout/sidebar-inbox.tsx"),
    bash("git status --short"),
    bash("npm run dev -- --port 1421 --strictPort false"),
  ]);
  subagents([{ id: `${turnId}-mock`, name: "mock data audit", tools: 3, ms: 9_000 }]);
  tools([
    bash("codemux browser open http://localhost:1421/ 2>&1 | tail -5"),
    bash("codemux browser snapshot --dom"),
  ]);
  frames.push(() => {
    const workspaceId = appState.active_workspace_id;
    if (!workspaceId) return;
    const existing = appState.agent_browser_sessions.find(
      (session) => session.workspace_id === workspaceId,
    );
    const fields = {
      current_url: "http://localhost:1421/",
      is_active: true,
      pane_id: null,
      browser_id: null,
      user_dismissed: false,
      right_panel_docked: false,
    };
    if (existing) {
      Object.assign(existing, fields);
    } else {
      appState.agent_browser_sessions.push({
        session_id: `agent-browser-${workspaceId}`,
        workspace_id: workspaceId,
        cli_session_name: "devmock-worklog",
        stream_url: "ws://127.0.0.1:9777",
        ...fields,
      });
    }
    emitAppState();
  });
  subagents([{ id: `${turnId}-shots`, name: "screenshot pass", tools: 5, ms: 25_000 }]);
  tools([
    read("src/components/layout/sidebar-inbox-card.test.tsx"),
    bash("codemux browser screenshot"),
  ]);
  const heldId = `${turnId}-tool-held`;
  frames.push(() =>
    send({
      type: "item_completed",
      thread_id: threadId,
      turn_id: turnId,
      item: {
        kind: "tool_use",
        tool_name: "Bash",
        tool_use_id: heldId,
        input: { command: "npm run test -- src/components/layout/sidebar-inbox-card.test.tsx" },
      },
    }),
  );

  const finish = () => {
    send({
      type: "item_completed",
      thread_id: threadId,
      turn_id: turnId,
      item: { kind: "tool_result", tool_use_id: heldId, content: "161 passed", is_error: false },
    });
    send({
      type: "item_completed",
      thread_id: threadId,
      turn_id: turnId,
      item: { kind: "assistant_text", text: "Everything checks out — the work log stayed on one line." },
    });
    send({
      type: "turn_completed",
      thread_id: threadId,
      turn_id: turnId,
      status: { kind: "success" },
      usage: null,
    });
    send({
      type: "session_state_changed",
      thread_id: threadId,
      status: { status: "ready" },
    });
    chatActiveTurns.delete(threadId);
    chatTurnTimers.delete(threadId);
    drainChatQueue(threadId);
  };

  chatActiveTurns.set(threadId, turnId);
  let i = 0;
  const timer = window.setInterval(() => {
    const frame = frames[i++];
    if (frame) frame();
    if (i < frames.length) return;
    window.clearInterval(timer);
    const hold = window.setTimeout(finish, holdMs);
    chatTurnTimers.set(threadId, hold);
  }, intervalMs);
  chatTurnTimers.set(threadId, timer);
  return turnId;
}

/** Background-wait lifecycle, replayed from a real transcript: the agent
 *  launches a delegated subagent plus a background shell job, yields with
 *  "waiting on…" prose, and the provider emits a SUCCESSFUL `turn_completed`
 *  even though the session is still alive. Moments later the task
 *  notifications land, the model resumes in the SAME session (no new user
 *  prompt) and runs a long tool call before the real end. Drives the
 *  interim-turn-end handling in the reducer / transcript slots.
 *  `window.__codemuxChatMock.streamBackgroundWait()` triggers it on demand.
 *
 *  `holdMs` is how long the resumed Bash stays running before the turn
 *  truly finishes — long enough to screenshot the "resumed" state. */
function streamMockBackgroundWait(
  threadId: string = MOCK_CHAT_THREAD_ID,
  opts: { intervalMs?: number; holdMs?: number } = {},
): string {
  const turnId = `live-bgwait-${++mockChatTurnSeq}`;
  const intervalMs = Math.max(60, opts.intervalMs ?? 450);
  const holdMs = Math.max(1_000, opts.holdMs ?? 45_000);
  const send = (event: unknown) => emitChatEvent(threadId, event);
  const snap = (subagent: Record<string, unknown>) =>
    send({ type: "subagent_updated", thread_id: threadId, subagent });
  const item = (it: Record<string, unknown>) =>
    send({ type: "item_completed", thread_id: threadId, turn_id: turnId, item: it });
  const toolUse = (id: string, toolName: string, input: Record<string, unknown>) =>
    item({ kind: "tool_use", tool_name: toolName, tool_use_id: id, input });
  const toolResult = (id: string, content: string) =>
    item({ kind: "tool_result", tool_use_id: id, content, is_error: false });

  chatActiveTurns.set(threadId, turnId);
  const frames: Array<() => void> = [
    () =>
      send({
        type: "session_state_changed",
        thread_id: threadId,
        status: { status: "running", active_turn: turnId },
      }),
    () =>
      item({
        kind: "assistant_thinking",
        text: "Build the isolated container first, then fan out the catalog report while npm ci runs.",
      }),
    () => toolUse(`${turnId}-t0`, "Bash", { command: "docker build -t hermes-e2e -f Dockerfile.e2e ." }),
    () => toolResult(`${turnId}-t0`, "Successfully tagged hermes-e2e:latest"),
    () =>
      toolUse(`${turnId}-t1`, "Agent", {
        description: "Model-catalog report",
        prompt: "Read the provider catalog and report which models are missing.",
      }),
    () =>
      snap({
        subagent_id: "catalog",
        name: "Model-catalog report",
        agent_type: "general-purpose",
        model: "sonnet · high",
        status: "running",
        parent_item_id: `${turnId}-t1`,
      }),
    () =>
      toolUse(`${turnId}-t2`, "Bash", {
        command: "docker run --rm hermes-e2e npm ci",
        run_in_background: true,
      }),
    () => toolResult(`${turnId}-t2`, "Command running in background with ID: bg-npm-ci"),
    () =>
      snap({
        subagent_id: "bg-npm-ci",
        name: "npm ci (Docker)",
        status: "running",
        background_task: true,
        parent_item_id: `${turnId}-t2`,
      }),
    () =>
      item({
        kind: "assistant_text",
        text: "Waiting on the model-catalog report and the Docker `npm ci` — both still in flight.",
      }),
    // The provider's main loop yields here: a SUCCESSFUL result lands even
    // though the session keeps going.
    () =>
      send({
        type: "turn_completed",
        thread_id: threadId,
        turn_id: turnId,
        status: { kind: "success" },
        usage: null,
      }),
    // Nothing happens for a while: the model is parked until a task
    // notification arrives. This is the window that used to read as done.
    () => undefined,
    () => undefined,
    () => undefined,
    () => undefined,
    () => undefined,
    () => undefined,
    () =>
      snap({
        subagent_id: "catalog",
        status: "completed",
        result_text: "3 models missing from the catalog · report attached",
        tool_use_count: 6,
        duration_ms: 9_000,
      }),
    // The adapter surfaces the spawn's tool_result only once the task's
    // terminal notification lands.
    () => toolResult(`${turnId}-t1`, "3 models missing from the catalog · report attached"),
    () =>
      snap({
        subagent_id: "bg-npm-ci",
        status: "completed",
        background_task: true,
        result_text: "added 812 packages in 41s",
      }),
    // Task notifications woke the model: it resumes in the same session.
    () =>
      item({
        kind: "assistant_thinking",
        text: "Both reports are in. Run the end-to-end suite inside the container now.",
      }),
    () =>
      toolUse(`${turnId}-t3`, "Bash", {
        command: "docker run --rm hermes-e2e npm test -- --runInBand",
      }),
  ];

  let i = 0;
  const timer = window.setInterval(() => {
    const frame = frames[i++];
    if (frame) frame();
    if (i < frames.length) return;
    window.clearInterval(timer);
    chatTurnTimers.delete(threadId);
    // The resumed tool call runs for a while, then the turn really ends.
    const hold = window.setTimeout(() => {
      chatTurnTimers.delete(threadId);
      toolResult(`${turnId}-t3`, "Tests: 48 passed, 48 total\nTime: 38.2s");
      item({
        kind: "assistant_text",
        text: "End-to-end suite passes inside the isolated container — the fix is verified.",
      });
      send({
        type: "turn_completed",
        thread_id: threadId,
        turn_id: turnId,
        status: { kind: "success" },
        usage: null,
      });
      send({
        type: "session_state_changed",
        thread_id: threadId,
        status: { status: "ready" },
      });
      chatActiveTurns.delete(threadId);
      drainChatQueue(threadId);
    }, holdMs);
    chatTurnTimers.set(threadId, hold);
  }, intervalMs);
  chatTurnTimers.set(threadId, timer);
  return turnId;
}

/** Dead-run detection QA (issue #154): fire a `run_stalled` on a thread,
 *  first flipping it to `streaming` so the amber "no activity" tail notice
 *  renders (the notice only shows mid-turn). */
function streamMockRunStalled(
  threadId: string = MOCK_CHAT_THREAD_ID,
  silentForSecs = 700,
): void {
  emitChatEvent(threadId, {
    type: "session_state_changed",
    thread_id: threadId,
    status: { status: "running", active_turn: `stall-turn-${Date.now()}` },
  });
  emitChatEvent(threadId, {
    type: "run_stalled",
    thread_id: threadId,
    silent_for_secs: silentForSecs,
  });
}

/** Provider-health QA: per-provider override served by the
 *  `agent_chat_provider_health` mock handler. Absent → healthy. */
type MockProviderKind =
  | "acp"
  | "hermes"
  | "claude"
  | "codex"
  | "cursor"
  | "grok"
  | "antigravity"
  | "opencode";
const mockProviderHealth: Partial<
  Record<MockProviderKind, ProviderHealthReport>
> = {};

/** How healthy mock agents report signing in: Claude behind a proxy and
 *  Codex on a custom model provider. */
const MOCK_AUTH_LABELS: Partial<Record<MockProviderKind, string>> = {
  claude: "Custom endpoint · gateway.example.com",
  codex: "Custom provider · cliproxy",
};

// `?providerHealth=mixed` seeds a machine with one signed-out and two
// missing agents, for the first-run agent strip and the automation form.
if (new URLSearchParams(location.search).get("providerHealth") === "mixed") {
  Object.assign(mockProviderHealth, {
    codex: { provider: "codex", status: "error", installed: true, message: "Codex CLI is not authenticated. Run `codex login` and retry.", version: "0.0.0-mock" },
    cursor: { provider: "cursor", status: "error", installed: false, message: "Cursor Agent CLI (`cursor-agent`) is not installed or not on PATH.", version: null },
    grok: { provider: "grok", status: "error", installed: false, message: "Grok CLI (`grok`) is not installed or not on PATH.", version: null },
  } satisfies Partial<Record<MockProviderKind, ProviderHealthReport>>);
}

// `?agents=none`: a fresh machine where no agent can run yet (Claude Code
// installed but signed out, the rest missing), for the first-run "Connect an
// agent" card. `?agents=opencode-only` leaves just OpenCode ready, for the
// status line under the landing. Pair with `?fixture=session-import` for
// the zero-project landing.
const agentsFixture = new URLSearchParams(location.search).get("agents");
if (agentsFixture === "none" || agentsFixture === "opencode-only") {
  const missing = (provider: MockProviderKind, name: string): ProviderHealthReport => ({
    provider, status: "error", installed: false, message: `${name} is not installed or not on PATH.`, version: null,
  });
  Object.assign(mockProviderHealth, {
    claude: { provider: "claude", status: "error", installed: true, message: "Claude Code is not signed in. Run `claude auth login`.", version: "0.0.0-mock", login_command: "claude auth login" },
    codex: missing("codex", "Codex CLI (`codex`)"),
    cursor: missing("cursor", "Cursor Agent CLI (`cursor-agent`)"),
    grok: missing("grok", "Grok CLI (`grok`)"),
    antigravity: missing("antigravity", "Antigravity CLI (`agy`)"),
    ...(agentsFixture === "none" ? { opencode: missing("opencode", "OpenCode CLI (`opencode`)") } : {}),
  } satisfies Partial<Record<MockProviderKind, ProviderHealthReport>>);
}

/** Inject (or clear, with `null`) a provider health failure, then nudge
 *  the frontend store to re-probe immediately so the chat surfaces'
 *  status banner reflects it without waiting out the TTL. */
function setMockProviderHealth(
  provider: MockProviderKind,
  health: Partial<ProviderHealthReport> | null,
): void {
  if (health === null) {
    delete mockProviderHealth[provider];
  } else {
    mockProviderHealth[provider] = {
      provider,
      status: "error",
      installed: true,
      message: null,
      version: null,
      ...health,
    };
  }
  void import("@/stores/provider-health-store").then((m) =>
    m.useProviderHealth.getState().refresh(provider, { force: true }),
  );
}

/** Session-death QA: emit the `session_state_changed { error }` the
 *  provider watchdogs fire when a sidecar/server dies WITHOUT a
 *  recoverable turn id. Drives the inline red "Session error" notice. */
function sessionErrorMockRun(
  threadId: string = MOCK_CHAT_THREAD_ID,
  message = "claude-agent sidecar exited unexpectedly",
): void {
  emitChatEvent(threadId, {
    type: "session_state_changed",
    thread_id: threadId,
    status: { status: "running", active_turn: `err-turn-${Date.now()}` },
  });
  emitChatEvent(threadId, {
    type: "session_state_changed",
    thread_id: threadId,
    status: { status: "error", message },
  });
}

/** Signed-out QA: the turn a signed-out Claude CLI produces. The SDK
 *  reports `authentication_failed` on the assistant message, which the
 *  transcript renders as the "isn't signed in" card with its actions. */
function signedOutMockRun(threadId: string = MOCK_CHAT_THREAD_ID): void {
  const turnId = `signed-out-turn-${Date.now()}`;
  emitChatEvent(threadId, {
    type: "session_state_changed",
    thread_id: threadId,
    status: { status: "running", active_turn: turnId },
  });
  emitChatEvent(threadId, {
    type: "runtime_warning",
    thread_id: threadId,
    message: "assistant error: authentication_failed",
    original_payload: null,
  });
  emitChatEvent(threadId, {
    type: "turn_completed",
    thread_id: threadId,
    turn_id: turnId,
    status: { kind: "success" },
    usage: null,
  });
}

/** Dead-run detection QA (issue #154): settle a live turn with a synthetic
 *  `child_exited` error — exactly what the provider watchdogs emit when a
 *  sidecar/server dies mid-turn. Drives the "Run interrupted" divider and
 *  the composer's Continue chip. */
function interruptMockRun(threadId: string = MOCK_CHAT_THREAD_ID): void {
  const turnId = `interrupted-turn-${Date.now()}`;
  emitChatEvent(threadId, {
    type: "session_state_changed",
    thread_id: threadId,
    status: { status: "running", active_turn: turnId },
  });
  emitChatEvent(threadId, {
    type: "turn_completed",
    thread_id: threadId,
    turn_id: turnId,
    status: {
      kind: "error",
      subtype: "child_exited",
      message: "claude-agent sidecar exited unexpectedly",
    },
    usage: null,
  });
}

/** The chat in the active workspace's focused pane, else the seeded one. */
function activeMockChatThreadId(): string {
  const workspace = findWorkspace(appState.active_workspace_id);
  const surface = workspace?.surfaces.find(
    (candidate) => candidate.surface_id === workspace.active_surface_id,
  );
  const pane = surface
    ? leafPaneNodes(surface.root).find((node) => node.pane_id === surface.active_pane_id)
    : undefined;
  return (pane?.kind === "agent_chat" && pane.thread_id) || MOCK_CHAT_THREAD_ID;
}

let mockDelegatedTabSeq = 0;

/** Mirror of the backend's `create_background_chat_tab`: the child's chat
 *  tab lands after the parent's tab and its earlier delegated children,
 *  and focus stays where it was. */
function openMockDelegatedTab(parentThreadId: string, child: MockDelegatedChild): void {
  if (findChatPaneLocation(child.threadId)) return;
  const location = findChatPaneLocation(parentThreadId);
  if (!location) return;
  const { workspace, surface: parentSurface } = location;
  const n = ++mockDelegatedTabSeq;
  const title = `${child.label} · ${child.title}`;
  const parentRoot = parentSurface.root;
  const pane: PaneNodeSnapshot = {
    kind: "agent_chat",
    pane_id: `pane-delegated-${n}`,
    title,
    thread_id: child.threadId,
    provider: child.provider,
    cwd: parentRoot.kind === "agent_chat" ? parentRoot.cwd : null,
  };
  const surface: SurfaceSnapshot = {
    surface_id: `surface-delegated-${n}`,
    title,
    root: pane,
    active_pane_id: pane.pane_id,
  };
  const tab: TabSnapshot = {
    tab_id: `tab-delegated-${n}`,
    kind: "terminal",
    title,
    surface_id: surface.surface_id,
    browser_id: null,
    icon: null,
  };
  const tabs = [...workspace.tabs];
  const parentIndex = tabs.findIndex(
    (candidate) => candidate.surface_id === parentSurface.surface_id,
  );
  // After the parent's earlier children too, so tabs read in the order the
  // tasks were handed off, like the card.
  const isSiblingTab = (candidate: TabSnapshot) => {
    const root = workspace.surfaces.find(
      (s) => s.surface_id === candidate.surface_id,
    )?.root;
    return (
      root?.kind === "agent_chat" &&
      root.thread_id != null &&
      mockDelegatedChildParent(root.thread_id) === parentThreadId
    );
  };
  let at = parentIndex + 1;
  while (at < tabs.length && isSiblingTab(tabs[at])) at += 1;
  tabs.splice(at, 0, tab);
  const next = { ...workspace, tabs, surfaces: [...workspace.surfaces, surface] };
  appState = {
    ...appState,
    workspaces: appState.workspaces.map((candidate) =>
      candidate === workspace ? next : candidate,
    ),
  };
  emitAppState();
}

function openMockLaunchedWorkspace(launch: MockWorkspaceLaunch): void {
  const parent = findWorkspace("ws-codemux-chat");
  if (!parent) return;
  const workspace = buildWorktreeWorkspace(parent.project_root ?? parent.cwd, launch.branch);
  workspace.title = launch.title;
  workspace.base_branch = "main";
  const surface = workspace.surfaces[0];
  surface.title = launch.title;
  if (surface.root.kind === "agent_chat") {
    surface.root.thread_id = launch.threadId;
    surface.root.provider = launch.provider;
    surface.root.title = launch.title;
  }
  workspace.tabs[0].title = launch.title;
  const turnId = `turn-${launch.threadId}`;
  mockImportedRecords.set(launch.threadId, {
    thread_id: launch.threadId, workspace_id: workspace.workspace_id,
    cwd: workspace.cwd, provider: launch.provider, title: launch.title,
    sdk_session_id: `sdk-${launch.threadId}`,
    created_at: new Date().toISOString(), last_active_at: new Date().toISOString(),
    model: null, effort: null, context_window: null,
    permission_mode: launch.provider === "claude" ? "bypassPermissions" : "danger-full-access",
  });
  mockImportedPayloads.set(launch.threadId, [
    { type: "user_message", thread_id: launch.threadId, text: launch.message },
    { type: "session_state_changed", thread_id: launch.threadId, status: { status: "running", active_turn: turnId } },
    { type: "item_completed", thread_id: launch.threadId, turn_id: turnId, item: { kind: "assistant_text", text: "I’ll investigate the bug and run the focused checks." } },
  ].map((event) => JSON.stringify(event)));
  chatActiveTurns.set(launch.threadId, turnId);
  appState = {
    ...appState,
    workspaces: [...appState.workspaces, workspace],
    pane_statuses: { ...appState.pane_statuses, [surface.active_pane_id]: "working" },
  };
  emitAppState();
}

/** Script the cross-provider delegation flow (see `delegation-mock.ts`) on
 *  the active chat, or on `threadId` when given. */
function streamMockDelegatedTask(
  opts: DelegatedTaskOptions = {},
  threadId: string = activeMockChatThreadId(),
) {
  return streamDelegatedTask(
    { emit: (thread, event) => {emitChatEvent(thread, event); emitEvent("delegation-changed", {parent_thread_id: thread});}, openChildTab: openMockDelegatedTab },
    threadId,
    opts,
  );
}

// ── Secret requests (`request_secret`) ──────────────────────────────
//
// `window.__codemuxChatMock.requestSecret()` plays a turn whose agent asks
// for an API token. Saving or declining the card settles the tool call and
// ends the turn, like the real host tool.

const mockSecretRequests = new Map<string, import("@/tauri/types").SecretRequest>();
const mockSecretTurns = new Map<string, { threadId: string; turnId: string; toolUseId: string }>();

function emitMockSecretRequests(threadId: string): void {
  emitEvent("secret-requests-changed", {
    thread_id: threadId,
    requests: [...mockSecretRequests.values()].filter((r) => r.thread_id === threadId),
  });
}

function streamMockSecretRequest(
  threadId: string = MOCK_CHAT_THREAD_ID,
  opts: { label?: string; reason?: string; placeholder?: string } = {},
): string {
  const turnId = `live-secret-${++mockChatTurnSeq}`;
  const toolUseId = `${turnId}-t0`;
  const id = `secret-${mockChatTurnSeq}`;
  const label = opts.label ?? "Fly.io API token";
  const reason =
    opts.reason ??
    "To deploy the preview app. Create one at fly.io/user/personal_access_tokens with deploy access.";
  const send = (event: unknown) => emitChatEvent(threadId, event);
  chatActiveTurns.set(threadId, turnId);
  send({ type: "user_message", thread_id: threadId, client_nonce: `${turnId}-nonce`, text: "Deploy the preview app to Fly." });
  send({ type: "session_state_changed", thread_id: threadId, status: { status: "running", active_turn: turnId } });
  send({
    type: "item_completed",
    thread_id: threadId,
    turn_id: turnId,
    item: { kind: "assistant_text", text: "Deploying needs a Fly.io token, and this machine has none. I'll ask for it privately." },
  });
  send({
    type: "item_completed",
    thread_id: threadId,
    turn_id: turnId,
    item: {
      kind: "tool_use",
      tool_name: "mcp__codemux__request_secret",
      tool_use_id: toolUseId,
      input: { label, reason, placeholder: opts.placeholder ?? "fo1_…" },
    },
  });
  mockSecretRequests.set(id, {
    id,
    thread_id: threadId,
    label,
    reason,
    placeholder: opts.placeholder ?? "fo1_…",
    expires_at_ms: Date.now() + 15 * 60_000,
  });
  mockSecretTurns.set(id, { threadId, turnId, toolUseId });
  emitMockSecretRequests(threadId);
  return id;
}

function answerMockSecretRequest(requestId: string, answer: { type: string; secret?: string }): void {
  const request = mockSecretRequests.get(requestId);
  const turn = mockSecretTurns.get(requestId);
  if (!request || !turn) throw "This request has ended. Ask the agent again if it still needs it.";
  if (answer.type === "save" && !answer.secret?.trim()) throw "Enter the secret, or decline.";
  mockSecretRequests.delete(requestId);
  mockSecretTurns.delete(requestId);
  emitMockSecretRequests(turn.threadId);
  const saved = answer.type === "save";
  const send = (event: unknown) => emitChatEvent(turn.threadId, event);
  const file = "/run/user/1000/codemux/secrets/3f9c2a7e5b8d4e61a0c9f2b7d6e1a4c8";
  setTimeout(() => {
    send({
      type: "item_completed",
      thread_id: turn.threadId,
      turn_id: turn.turnId,
      item: {
        kind: "tool_result",
        tool_use_id: turn.toolUseId,
        is_error: false,
        content: JSON.stringify(saved ? { status: "saved", file } : { status: "declined" }),
      },
    });
    if (saved) {
      send({
        type: "item_completed",
        thread_id: turn.threadId,
        turn_id: turn.turnId,
        item: { kind: "tool_use", tool_name: "Bash", tool_use_id: `${turn.turnId}-t1`, input: { command: `FLY_API_TOKEN="$(cat '${file}')" fly deploy --app preview-web` } },
      });
      send({
        type: "item_completed",
        thread_id: turn.threadId,
        turn_id: turn.turnId,
        item: { kind: "tool_result", tool_use_id: `${turn.turnId}-t1`, is_error: false, content: "==> Monitoring deployment\n  1 desired, 1 placed, 1 healthy\nv12 deployed successfully" },
      });
    }
    send({
      type: "item_completed",
      thread_id: turn.threadId,
      turn_id: turn.turnId,
      item: {
        kind: "assistant_text",
        text: saved
          ? "Deployed v12 to preview-web. The token stayed out of this chat; I only read it inside the deploy command."
          : "Okay, I won't deploy. Run `fly deploy --app preview-web` yourself when you're ready.",
      },
    });
    send({ type: "turn_completed", thread_id: turn.threadId, turn_id: turn.turnId, status: { kind: "success" }, usage: null });
    chatActiveTurns.delete(turn.threadId);
  }, 400);
}

// Expose the stream triggers for browser-console / automation use.
(
  window as unknown as {
    __codemuxChatMock: {
      threadId: string;
      streamReply: typeof streamMockChatReply;
      streamSubagents: typeof streamMockSubagents;
      streamDelegatedTask: typeof streamMockDelegatedTask;
      streamBackgroundWait: typeof streamMockBackgroundWait;
      streamWorkLog: typeof streamMockWorkLog;
      streamRunStalled: typeof streamMockRunStalled;
      interruptRun: typeof interruptMockRun;
      sessionError: typeof sessionErrorMockRun;
      signedOut: typeof signedOutMockRun;
      setProviderHealth: typeof setMockProviderHealth;
      requestSecret: typeof streamMockSecretRequest;
    };
  }
).__codemuxChatMock = {
  threadId: MOCK_CHAT_THREAD_ID,
  streamReply: streamMockChatReply,
  streamSubagents: streamMockSubagents,
  streamDelegatedTask: streamMockDelegatedTask,
  streamBackgroundWait: streamMockBackgroundWait,
  streamWorkLog: streamMockWorkLog,
  streamRunStalled: streamMockRunStalled,
  interruptRun: interruptMockRun,
  sessionError: sessionErrorMockRun,
  signedOut: signedOutMockRun,
  setProviderHealth: setMockProviderHealth,
  requestSecret: streamMockSecretRequest,
};

// Expose the terminal flood + serialize triggers for browser-console /
// automation use (issue #128 scrollback serialize/restore e2e).
(
  window as unknown as {
    __codemuxTerminalMock: {
      flood: typeof floodTerminals;
      emitSerializeBuffers: typeof emitSerializeBuffers;
      emitOsc7: typeof emitOsc7;
      setForegroundJob: typeof setForegroundJob;
    };
  }
).__codemuxTerminalMock = {
  flood: floodTerminals,
  emitSerializeBuffers,
  emitOsc7,
  setForegroundJob,
};

// ── Editor disk overlay ──────────────────────────────────────────────
//
// `write_file` lands here and `read_file` prefers it, so saves round-trip
// in browser dev. `file_signature` bumps with every write, which lets the
// editor's on-disk change detection be exercised: simulate an agent edit to
// the most recently opened file with Ctrl+Alt+Shift+E, or
//   window.__codemuxEditorMock.agentWrite("/path/file.ts", "new content")

const mockDiskFiles = new Map<string, { content: string; version: number }>();
let lastMockReadPath: string | null = null;

function mockDiskWrite(path: string, content: string): void {
  const version = (mockDiskFiles.get(path)?.version ?? 0) + 1;
  mockDiskFiles.set(path, { content, version });
}

function mockFileSignature(path: string): string {
  return `mock:${mockDiskFiles.get(path)?.version ?? 0}`;
}

function mockAgentEdit(path = lastMockReadPath): void {
  if (!path) return;
  const current = mockDiskFiles.get(path)?.content ?? mockReadFile(path);
  const stamp = new Date().toLocaleTimeString();
  mockDiskWrite(path, `${current.trimEnd()}\n// Edited by an agent at ${stamp}\n`);
  console.info(`[mock::editor] agent edit -> ${path}`);
}

(
  window as unknown as {
    __codemuxEditorMock: {
      agentWrite: typeof mockDiskWrite;
      agentEdit: typeof mockAgentEdit;
    };
  }
).__codemuxEditorMock = { agentWrite: mockDiskWrite, agentEdit: mockAgentEdit };

// CLI-drivable triggers: the browser is driven by `codemux browser
// key-press` (no JS eval), so bind RARE combos to the same helpers.
// Capture phase + preventDefault/stopPropagation so the chord never
// reaches xterm. `e.code` (physical key) is used so the binding is
// layout-independent even while Alt mangles `e.key`.
window.addEventListener(
  "keydown",
  (e) => {
    if (!(e.ctrlKey && e.altKey && e.shiftKey)) return;
    if (e.code === "KeyF") {
      e.preventDefault();
      e.stopPropagation();
      console.info("[mock::terminal] key-combo Ctrl+Alt+Shift+F -> flood()");
      floodTerminals();
    } else if (e.code === "KeyS") {
      e.preventDefault();
      e.stopPropagation();
      console.info(
        "[mock::terminal] key-combo Ctrl+Alt+Shift+S -> emitSerializeBuffers()",
      );
      emitSerializeBuffers();
    } else if (e.code === "KeyE") {
      e.preventDefault();
      e.stopPropagation();
      mockAgentEdit();
    }
  },
  true,
);

// A small, mutable preset store so the preset bar + structured editor are
// exercisable in the browser dev environment. Mirrors the real backend:
// mutations update this object and re-emit `presets-changed`.
function mkPreset(
  p: Partial<TerminalPreset> & { id: string; name: string },
): TerminalPreset {
  return {
    description: null,
    commands: [],
    working_directory: null,
    launch_mode: "new_tab",
    icon: null,
    pinned: true,
    is_builtin: false,
    auto_run_on_workspace: false,
    auto_run_on_new_tab: false,
    kind: "cli",
    launch_config: null,
    ...p,
  };
}

const presetState: PresetStoreSnapshot = {
  presets: [
    mkPreset({
      id: "builtin-claude",
      name: "Claude Code",
      commands: ["claude --dangerously-skip-permissions"],
      icon: "claude",
      is_builtin: true,
    }),
    mkPreset({
      id: "builtin-codex",
      name: "Codex",
      commands: ["codex --dangerously-bypass-approvals-and-sandbox"],
      icon: "codex",
      is_builtin: true,
    }),
    mkPreset({
      id: "builtin-gemini",
      name: "Gemini",
      commands: ["gemini --yolo"],
      icon: "gemini",
      is_builtin: true,
    }),
    mkPreset({
      id: "builtin-copilot",
      name: "Copilot",
      commands: ["copilot --allow-all"],
      icon: "copilot",
      is_builtin: true,
    }),
    // Seeded LAST on purpose: the preset bar pins the native chat preset
    // to the far-left slot regardless of its position in the store, so
    // its trailing seed order proves that render-time pinning works.
    mkPreset({
      id: "builtin-chat-agent",
      name: "Chat Agent",
      icon: "chat-agent",
      kind: "chat_agent",
      is_builtin: true,
    }),
  ],
  bar_visible: true,
  default_preset_id: null,
};

function emitPresets(): void {
  emitEvent("presets-changed", presetState);
}

// A plausible dark palette so `useTerminalThemeSync` has real values to
// apply to xterm instead of choking on a partial object.
const THEME: ThemeColors = {
  accent: "#f59e0b",
  cursor: "#e5e7eb",
  foreground: "#e5e7eb",
  background: "#0a0a0a",
  selection_foreground: "#0a0a0a",
  selection_background: "#f59e0b",
  color0: "#1e1e1e",
  color1: "#f87171",
  color2: "#4ade80",
  color3: "#fbbf24",
  color4: "#60a5fa",
  color5: "#c084fc",
  color6: "#22d3ee",
  color7: "#e5e7eb",
  color8: "#6b7280",
  color9: "#ef4444",
  color10: "#22c55e",
  color11: "#f59e0b",
  color12: "#3b82f6",
  color13: "#a855f7",
  color14: "#06b6d4",
  color15: "#f9fafb",
};

// Opt-in desktop palette for Appearance previews (?omarchy=dark). Keep the
// fixture distinct from the mock terminal's amber default.
const OMARCHY_THEME: ThemeColors = {
  accent: "#7aa2f7", cursor: "#c0caf5", foreground: "#c0caf5", background: "#1a1b26",
  selection_foreground: "#c0caf5", selection_background: "#283457",
  color0: "#15161e", color1: "#f7768e", color2: "#9ece6a", color3: "#e0af68",
  color4: "#7aa2f7", color5: "#bb9af7", color6: "#7dcfff", color7: "#a9b1d6",
  color8: "#414868", color9: "#f7768e", color10: "#9ece6a", color11: "#e0af68",
  color12: "#7aa2f7", color13: "#bb9af7", color14: "#7dcfff", color15: "#c0caf5",
};

// A neutral graphite canvas with a warm accent (?omarchy=amber): the case
// where accent-tinted raised surfaces drift away from a canvas-solved border.
const OMARCHY_AMBER_THEME: ThemeColors = {
  accent: "#ff9f0a", cursor: "#f2f2f7", foreground: "#f2f2f7", background: "#1c1c1e",
  selection_foreground: "#f2f2f7", selection_background: "#3a3a3c",
  color0: "#1c1c1e", color1: "#ff453a", color2: "#32d74b", color3: "#ffd60a",
  color4: "#0a84ff", color5: "#bf5af2", color6: "#64d2ff", color7: "#d1d1d6",
  color8: "#48484a", color9: "#ff6961", color10: "#30db5b", color11: "#ffd426",
  color12: "#409cff", color13: "#da8fff", color14: "#70d7ff", color15: "#f2f2f7",
};

// `?mockDisk=low` / `?mockDisk=full` puts the data volume under the warning
// or critical free-space threshold, for the resource monitor's disk row and
// its one-time toast.
const MOCK_DISK_FREE: Record<string, number> = {
  low: 3.4 * 1024 ** 3,
  full: 0.6 * 1024 ** 3,
};
const mockDiskFree =
  MOCK_DISK_FREE[new URLSearchParams(location.search).get("mockDisk") ?? ""] ??
  212 * 1024 ** 3;

function resourceMetrics(): ResourceMetricsSnapshot {
  return {
    app: {
      cpu: 3.2,
      memory: 412_000_000,
      main: { cpu: 1.1, memory: 180_000_000 },
      web_view: { cpu: 2.0, memory: 210_000_000 },
      other: { cpu: 0.1, memory: 22_000_000 },
    },
    workspaces: [],
    host: {
      total_memory: 32_000_000_000,
      free_memory: 18_000_000_000,
      used_memory: 14_000_000_000,
      memory_usage_percent: 43.75,
      cpu_core_count: 16,
      load_average_1m: 1.42,
    },
    disks: [
      { role: "app_data", total_bytes: 512 * 1024 ** 3, available_bytes: mockDiskFree },
    ],
    total_cpu: 3.2,
    total_memory: 412_000_000,
    collected_at: Date.now(),
  };
}

// ── Web Remote Access (mocked server state machine) ─────────────────
//
// A small mutable twin of the real `web_remote` server so the Settings →
// Remote Access panel is fully exercisable in plain-browser dev.
// enable/disable/set_config/approve/revoke all mutate this state and
// re-emit `web-remote-state-changed`, exactly like the backend's
// `emit_state_changed`. Starts DISABLED (matching the real default-off
// posture) with three seeded devices and approval mode on so the pending
// row shows the moment the server is turned on.

let webRemotePort = MOCK_WEB_REMOTE_PORT;
let webRemoteEnabled = false;
let webRemoteRequireApproval = true;
let webRemoteBindScope: WebRemoteBindScope = "loopback";
// Account mode (Stage A): on by default in the mock so the Settings → Remote
// Access "Account access" subsection is exercisable under `npm run dev`.
// `accountSignedIn` mirrors the desktop being signed into a Codemux account
// (the mock user is), which account mode requires.
let webRemoteAccountMode = true;
let webRemoteTrustAccount = false;
const webRemoteAccountSignedIn = true;
// The two ways in, each with its own switch under the kill switch. The relay
// registers a moment after it comes up so the "Registering…" state is visible.
let webRemoteLanEnabled = false;
let webRemoteRelayEnabled = false;
let webRemoteRegisteredAt: string | null = null;
let webRemoteRegisterTimer: ReturnType<typeof setTimeout> | null = null;
// The failure states each way in can be in, so the Settings pane's error
// surfaces are demoable (see `failBind` / `failRegistration` on
// `window.__codemuxRemoteMock`, and the `?webRemoteMock=` scenarios below).
let webRemoteBindError: string | null = null;
let webRemoteRegistrationError: string | null = null;
// The relay endpoint never came up (no identity key, so no node id either).
let webRemoteRelayDown = false;
const MOCK_RELAY_NODE_ID =
  "4f1c9a7e2b6d8053a1e4c7f0b9d2e6a3c5f8b1d4e7a0c3f6b9d2e5a8c1f4b7e0";

// Dev-only seeding for the Remote Access failure states (screenshots, manual
// QA): `?webRemoteMock=bind-failed` (listener down, relay registered),
// `registration-failed` (listener up, registration erroring), or `issue-404`
// (listener down and the relay silently never up — the pre-fix state).
{
  const scenario = new URLSearchParams(location.search).get("webRemoteMock");
  if (scenario) {
    webRemoteEnabled = true;
    webRemoteLanEnabled = true;
    webRemoteRelayEnabled = true;
  }
  if (scenario === "bind-failed" || scenario === "issue-404") {
    webRemoteBindError =
      "No Tailscale address found — connect Tailscale or choose a different access scope";
    webRemoteBindScope = "tailscale";
  }
  if (scenario === "issue-404") {
    webRemoteRelayDown = true;
  }
  if (scenario === "registration-failed") {
    webRemoteRegistrationError =
      "device registration returned 503 Service Unavailable";
  }
}

function webRemoteLanRunning(): boolean {
  return webRemoteEnabled && webRemoteLanEnabled && !webRemoteBindError;
}

function webRemoteRelayRunning(): boolean {
  return webRemoteEnabled && webRemoteRelayEnabled && !webRemoteRelayDown;
}

/** Mirror the backend's reconcile: the relay registers on its own schedule,
 *  independent of the LAN listener (and never while registration is failing). */
function reconcileMockRelay(): void {
  if (!webRemoteRelayRunning() || webRemoteRegistrationError) {
    if (webRemoteRegisterTimer) clearTimeout(webRemoteRegisterTimer);
    webRemoteRegisterTimer = null;
    webRemoteRegisteredAt = null;
    return;
  }
  if (webRemoteRegisteredAt || webRemoteRegisterTimer) return;
  webRemoteRegisterTimer = setTimeout(() => {
    webRemoteRegisterTimer = null;
    if (!webRemoteRelayRunning() || webRemoteRegistrationError) return;
    webRemoteRegisteredAt = new Date().toISOString();
    emitWebRemoteState();
  }, 1200);
}
reconcileMockRelay();

function buildWebRemoteRegistration(): WebRemoteRegistrationStatus {
  const registered = webRemoteRegisteredAt !== null;
  return {
    registered,
    device_id: "b7d0c1e2-mock-device",
    name: "mac-studio",
    node_id: webRemoteRelayEnabled && !webRemoteRelayDown ? MOCK_RELAY_NODE_ID : null,
    last_registered_at: webRemoteRegisteredAt,
    last_error: registered ? null : webRemoteRegistrationError,
  };
}
let webRemoteSessions: WebRemoteSessionView[] = mockWebRemoteSessions();
let webRemoteBlockedRelayBrowsers: BlockedRelayBrowser[] =
  new URLSearchParams(location.search).get("webRemoteMock") === "approval-recovery"
    ? [{ id: "mock-blocked-relay", name: "Relay browser 7C91AB23" }]
    : [];
const mockRelayBrowserIds = new Set(webRemoteBlockedRelayBrowsers.map((browser) => browser.id));

function blockMockRemoteBrowser(sessionId: string): WebRemoteStatus {
  const session = webRemoteSessions.find((session) => session.id === sessionId);
  if (session && mockRelayBrowserIds.has(sessionId)) {
    webRemoteBlockedRelayBrowsers = [
      ...webRemoteBlockedRelayBrowsers,
      { id: session.id, name: session.name },
    ];
  }
  webRemoteSessions = webRemoteSessions.filter((session) => session.id !== sessionId);
  emitWebRemoteState();
  return buildWebRemoteStatus();
}

let webRemoteLiveSeq = 0;

function buildWebRemoteStatus(): WebRemoteStatus {
  const relayRunning = webRemoteRelayRunning();
  const registered = webRemoteRegisteredAt !== null;
  return {
    enabled: webRemoteEnabled,
    running: webRemoteLanRunning(),
    lan_enabled: webRemoteLanEnabled,
    bind_error:
      webRemoteEnabled && webRemoteLanEnabled ? webRemoteBindError : null,
    port: webRemotePort,
    require_approval: webRemoteRequireApproval,
    bind_scope: webRemoteBindScope,
    active_connections: webRemoteEnabled
      ? webRemoteSessions.filter((s) => s.approved && s.connected).length
      : 0,
    // Mirrors the backend: distinct devices with a live socket (connected
    // implies approved). Drives the "N connected" badge + updater defer.
    connected_sessions: webRemoteEnabled
      ? webRemoteSessions.filter((s) => s.connected).length
      : 0,
    sessions: webRemoteSessions,
    account_mode_enabled: webRemoteAccountMode,
    trust_account_browsers: webRemoteTrustAccount,
    account_signed_in: webRemoteAccountSignedIn,
    relay_mode_enabled: webRemoteRelayEnabled,
    relay_running: relayRunning,
    iroh_node_id:
      webRemoteRelayEnabled && !webRemoteRelayDown ? MOCK_RELAY_NODE_ID : null,
    device_registered: registered,
    device_id: webRemoteRelayEnabled ? "b7d0c1e2-mock-device" : null,
    registration_error:
      relayRunning && !registered ? webRemoteRegistrationError : null,
  };
}

function emitWebRemoteState(): void {
  emitEvent("web-remote-state-changed", buildWebRemoteStatus());
}

// Console/automation hooks: inject devices so the live "device wants to
// connect" toast, the pending badge, and the account-vs-paired tagging can all
// be observed in dev.
//   window.__codemuxRemoteMock.addPendingDevice("iPad")
//   window.__codemuxRemoteMock.addAccountDevice("Work laptop")
//
// The invoke mock is a twin of the Tauri command surface, not the HTTP server,
// so it can't host the real `POST /api/pair-account` route (that's exercised by
// unit tests + a real server via `?remote=1`). `addAccountDevice` stands in for
// it: it simulates the outcome of a successful account sign-in — an
// `account`-sourced session appearing in the devices list, pending approval
// unless account browsers are trusted — so the Settings tagging + approval flow
// are fully demoable under `npm run dev`.
(
  window as unknown as {
    __codemuxRemoteMock: {
      addPendingDevice(name?: string): string;
      addAccountDevice(name?: string): string;
      setConnected(id: string, connected: boolean): void;
      failBind(reason?: string | null): void;
      failRegistration(reason?: string | null): void;
    };
  }
).__codemuxRemoteMock = {
  addPendingDevice(name?: string): string {
    const id = `sess-live-${++webRemoteLiveSeq}`;
    webRemoteSessions = [
      ...webRemoteSessions,
      {
        id,
        name: name ?? `New device ${webRemoteLiveSeq}`,
        user_agent:
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        created_at: new Date().toISOString(),
        last_seen_at: null,
        approved: false,
        connected: false,
        source: "pair",
      },
    ];
    emitWebRemoteState();
    return id;
  },
  addAccountDevice(name?: string): string {
    const id = `sess-acct-${++webRemoteLiveSeq}`;
    webRemoteSessions = [
      ...webRemoteSessions,
      {
        id,
        name: name ?? `Account device ${webRemoteLiveSeq}`,
        user_agent:
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        created_at: new Date().toISOString(),
        last_seen_at: null,
        // Account sessions start pending unless account browsers are trusted.
        approved: webRemoteTrustAccount,
        connected: false,
        source: "account",
      },
    ];
    emitWebRemoteState();
    return id;
  },
  setConnected(id: string, connected: boolean): void {
    webRemoteSessions = webRemoteSessions.map((s) =>
      s.id === id ? { ...s, connected } : s,
    );
    emitWebRemoteState();
  },
  // Simulate the LAN listener failing to bind (pass `null` to heal it):
  //   window.__codemuxRemoteMock.failBind()
  failBind(reason?: string | null): void {
    webRemoteBindError =
      reason === undefined
        ? `bind 0.0.0.0:${webRemotePort}: Address already in use (os error 98)`
        : reason;
    emitWebRemoteState();
  },
  // Simulate device registration failing (pass `null` to heal it):
  //   window.__codemuxRemoteMock.failRegistration()
  failRegistration(reason?: string | null): void {
    webRemoteRegistrationError =
      reason === null
        ? null
        : (reason ?? "device registration returned 503 Service Unavailable");
    reconcileMockRelay();
    emitWebRemoteState();
  },
};

// ── Command router ──────────────────────────────────────────────────
//
// Keyed by exact Tauri command name. Boot-critical reads return seed
// data; mutators patch `appState` and re-emit. Args arrive with the
// SAME camelCase keys the `src/tauri/commands.ts` wrappers pass.

type Args = Record<string, unknown>;
type Handler = (args: Args) => unknown;

/** Per-project scripts saved through `set_project_scripts`, keyed by path. */
const mockProjectScripts = new Map<string, ProjectScripts>();

/** The seeded preview PNG as an image-read response. */
function mockPreviewImageBytes() {
  const encoded = MOCK_USER_IMAGE_DATA_URL.split(",")[1] ?? "";
  return {
    bytes: Array.from(Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))),
    media_type: "image/png",
  };
}

/** In-memory staging store for `agent_chat_stage_image` (keyed by the
 *  fake absolute path returned to the frontend). Serves `agent_chat_read_image`
 *  so the IPC-read image fallback works end-to-end in `npm run dev`. */
const stagedImages = new Map<
  string,
  { bytes: Uint8Array; mediaType: string }
>();
let stagedImageSeq = 0;
function mockStageImage(bytes: Uint8Array, mediaType: string) {
  const ext = mediaType.split("/")[1] ?? "png";
  const path = `${MOCK_HOME_DIR}/.codemux/staging/chat-image-${++stagedImageSeq}.${ext}`;
  stagedImages.set(path, { bytes, mediaType });
  return { path, media_type: mediaType };
}

/**
 * What each host declares, mirroring the Rust adapters.
 *
 * GitHub: everything. GitLab: everything but the verdict it does not
 * have. Anything else: nothing — an unverified declaration is worse than
 * none, because the backend refuses undeclared operations, so the honest
 * blank renders read-only rather than drawing controls that would fail.
 */
const NO_MOCK_OPERATIONS: ProviderOperations = {
  list_read: false,
  comment: false,
  approve: false,
  request_changes: false,
  line_comments: false,
  merge_with_strategies: false,
  draft_ready_close_reopen: false,
  checks_status: false,
  timeline: false,
  thread_reply: false,
  thread_resolve: false,
};

const ALL_MOCK_OPERATIONS: ProviderOperations = {
  list_read: true,
  comment: true,
  approve: true,
  request_changes: true,
  line_comments: true,
  merge_with_strategies: true,
  draft_ready_close_reopen: true,
  checks_status: true,
  timeline: true,
  thread_reply: true,
  thread_resolve: true,
};

/** Flipped by `__codemuxMockThreadOpsOff` so the read-only thread list
 *  (a host that serves threads but declares neither write) can be looked
 *  at without inventing a fifth seeded host.
 *
 *  Kept in localStorage because the declaration is read once per minute
 *  and cached: a reload is the quickest way to make the new answer take
 *  effect, and a switch that a reload undid would be unusable. */
const THREAD_OPS_OFF_KEY = "codemux-mock-thread-ops-off";
let mockThreadOpsDeclared = localStorage.getItem(THREAD_OPS_OFF_KEY) !== "1";

const MOCK_PROVIDER_OPERATIONS: Record<string, ProviderOperations> = {
  github: ALL_MOCK_OPERATIONS,
  // No request-changes verdict on the host, and no line-comment route
  // in this build — see `GitLabProvider::operations`.
  gitlab: { ...ALL_MOCK_OPERATIONS, request_changes: false, line_comments: false },
};

/** VS Code Marketplace fixtures for the theme import panel. */
const MOCK_MARKETPLACE_THEMES = [
  {
    extension_id: "sdras.night-owl",
    display_name: "Night Owl",
    publisher: "sdras",
    install_count: 3_412_000,
    version: "2.1.1",
    vsix_url: "https://example.test/night-owl.vsix",
  },
  {
    extension_id: "github.github-vscode-theme",
    display_name: "GitHub Theme",
    publisher: "GitHub",
    install_count: 9_100_000,
    version: "6.3.4",
    vsix_url: "https://example.test/github-theme.vsix",
  },
];

const mockThemeFile = (name: string, type: "light" | "dark", colors: Record<string, string>) =>
  JSON.stringify({ name, type, colors }, null, 2);

const MOCK_MARKETPLACE_VARIANTS: Record<string, unknown[]> = {
  "https://example.test/night-owl.vsix": [
    {
      label: "Night Owl",
      ui_theme: "vs-dark",
      scheme: "dark",
      content: mockThemeFile("Night Owl", "dark", {
        "editor.background": "#011627",
        "editor.foreground": "#d6deeb",
        "button.background": "#5f7e97",
        "sideBar.background": "#011627",
      }),
    },
  ],
  "https://example.test/github-theme.vsix": [
    {
      label: "GitHub Dark",
      ui_theme: "vs-dark",
      scheme: "dark",
      content: mockThemeFile("GitHub Dark", "dark", {
        "editor.background": "#0d1117",
        "editor.foreground": "#e6edf3",
        "button.background": "#238636",
        "sideBar.background": "#010409",
      }),
    },
    {
      label: "GitHub Light",
      ui_theme: "vs",
      scheme: "light",
      content: mockThemeFile("GitHub Light", "light", {
        "editor.background": "#ffffff",
        "editor.foreground": "#1f2328",
        "button.background": "#1f883d",
        "sideBar.background": "#f6f8fa",
      }),
    },
  ],
};

const mockHooks = [{
  key: "project:/demo/.codex/hooks.json:Stop:0", currentHash: "demo-hook-version", eventName: "stop",
  handlerType: "command", command: "npm run check", source: "project", sourcePath: "/demo/.codex/hooks.json",
  enabled: false, isManaged: false, trustStatus: "untrusted", timeoutSec: 30, matcher: null,
}];

// Explicit synthetic onboarding fixture; never reports a real OAuth completion.
const chatGptFixture = new URLSearchParams(window.location.search).get("fixture");
const chatGptOnboardingFixture = chatGptFixture === "chatgpt-onboarding" || chatGptFixture === "chatgpt-connected";
let mockLocalWorkbench = false;
let mockChatGptStatus: import("@/tauri/chatgpt").ChatGptStatus = {
  phase: chatGptFixture === "chatgpt-connected" ? "connected" : "disconnected",
  attemptId: null,
  email: chatGptFixture === "chatgpt-connected" ? "builder@example.com" : null,
  error: null, profiles: [], activeProfileId: chatGptFixture === "chatgpt-connected" ? "demo-connection" : null,
  welcomePending: chatGptFixture === "chatgpt-connected", installed: true,
};
const mockChatGptRead = () => structuredClone(mockChatGptStatus);
/** The repo-shaped file list behind both search dialogs in browser dev. */
const MOCK_SEARCH_PATHS = [
  "AGENTS.md",
  "README.md",
  "CLAUDE.md",
  "package.json",
  "CONTRIBUTING.md",
  "src/components/layout/right-panel.tsx",
  "src/stores/ui-store.ts",
  "src-tauri/Cargo.toml",
  // No real filesystem backs browser dev, so an opened image always
  // 404s — which is exactly what makes the ImageViewer failure card
  // reachable here.
  "docs/screenshots/dashboard.png",
];

// ── Devices (SSH hosts) ─────────────────────────────────────────────
//
// Mutable so Settings → Devices can add, rename, set up and remove devices
// end to end. Reachability is what the inventory poller last saw: zeus is
// up with Remote Control serving, pandora has been unreachable for two
// days, and nas answers SSH but has no helper — the "Needs setup" state.

const mockHosts: HostView[] = [
  { id: 1, server_id: "srv-pandora", name: "pandora", ssh_target: "deus@pandora" },
  { id: 2, server_id: "srv-zeus", name: "zeus", ssh_target: "deus@zeus" },
  { id: 3, server_id: "srv-nas", name: "nas", ssh_target: "deus@nas" },
].map((host) => ({
  ...host,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  dirty: false,
}));

type MockProviderReport = {
  provider: string; installed_version: string | null; latest_version: string | null;
  available: boolean; manager: string; can_update: boolean; message: string | null;
};
const mockReport = (provider: string, installed: string, latest: string, manager: string, can_update = true, message: string | null = null): MockProviderReport => ({
  provider, installed_version: installed, latest_version: latest, available: installed !== latest, manager, can_update, message,
});
const mockLocalProviders: MockProviderReport[] = [
  mockReport("claude", "2.3.11", "2.3.14", "Omarchy · mise"),
  mockReport("codex", "0.162.1", "0.163.0", "Omarchy · mise"),
  mockReport("cursor", "2026.09.28-6e1f2a4", "2026.09.28-6e1f2a4", "Omarchy system package", false, "This provider is owned by the system. Run `omarchy update` in a terminal, then restart Codemux."),
  mockReport("opencode", "1.18.35", "1.18.35", "Omarchy · mise"),
];
const mockDeviceProviders = new Map<number, { helper: string; running: string; providers: MockProviderReport[] }>([
  [2, { helper: "0.23.2", running: "0.23.2", providers: [
    mockReport("claude", "2.3.9", "2.3.14", "Claude updater"),
    mockReport("codex", "0.161.0", "0.163.0", "npm"),
    mockReport("opencode", "1.18.30", "1.18.35", "npm"),
  ] }],
  [3, { helper: "0.24.0", running: "0.24.0", providers: [
    mockReport("codex", "0.163.0", "0.163.0", "npm"),
  ] }],
]);
const mockDeviceRefreshFailures = new Set<number>();

const mockHostStatus = new Map<number, HostStatusView>([
  [1, {
    host_id: 1,
    probed: true,
    reachable: false,
    last_seen_at: "2026-08-25T18:00:00Z",
    last_error: "unreachable: connection timed out",
    disk_bytes: null,
    remote_control_serving: false,
  }],
  [2, {
    host_id: 2,
    probed: true,
    reachable: true,
    last_seen_at: "2026-08-27T18:44:00Z",
    last_error: null,
    disk_bytes: 4_402_341_478,
    remote_control_serving: true,
  }],
  [3, {
    host_id: 3,
    probed: true,
    reachable: true,
    last_seen_at: "2026-08-27T18:44:00Z",
    last_error: "codemux-remote is not installed on this host",
    disk_bytes: null,
    remote_control_serving: false,
  }],
]);

/** Devices with codemux-remote installed. */
const mockInstalledHosts = new Set<number>([1, 2]);

const MOCK_REMOTE_VERSION = "0.23.1";
const MOCK_REMOTE_HOME = "/home/deus";

function mockHostStatusRows(): HostStatusView[] {
  return mockHosts.map((host) => ({
    ...(mockHostStatus.get(host.id) ?? {
      host_id: host.id,
      probed: false,
      reachable: false,
      last_seen_at: null,
      last_error: null,
      disk_bytes: null,
      remote_control_serving: false,
    }),
  }));
}

function findMockHost(id: unknown): HostView {
  const host = mockHosts.find((h) => h.id === Number(id));
  if (!host) throw `Host not found: ${String(id)}`;
  return host;
}

/** What a finished install leaves behind: the helper is there and the
 *  device answers cleanly. Pushed like a poller round. */
function markMockHostInstalled(id: number): void {
  mockInstalledHosts.add(id);
  const status = mockHostStatus.get(id);
  if (status) {
    mockHostStatus.set(id, {
      ...status,
      probed: true,
      reachable: true,
      last_error: null,
      last_seen_at: new Date().toISOString(),
    });
  }
  emitEvent("hosts-status-changed", mockHostStatusRows());
}

const customAcpMock = createCustomAcpMock(emitEvent);

const agentConnectorMock = createAgentConnectorMock(() => emitEvent("agent-connector-changed", null));

// Dev-only console hook for the outside-assistant approval screenshots.
(window as unknown as { __codemuxAgentConnectorMock: typeof agentConnectorMock }).__codemuxAgentConnectorMock = agentConnectorMock;

// `?fixture=outside-assistants`: network connections on behind a saved HTTPS
// origin, with one signed-in assistant, one bot token and one request
// waiting for approval. `?fixture=outside-assistants-failed`: the listener
// could not bind its port. Synthetic names and hosts only.
const outsideAssistantsFixture = new URLSearchParams(window.location.search).get("fixture");
if (outsideAssistantsFixture === "outside-assistants") {
  const { handlers } = agentConnectorMock;
  handlers.agent_connector_set_config({ enabled: true, publicOrigin: "https://studio.example.ts.net" });
  const signIn = agentConnectorMock.addPendingClient("Claude Code", "https://claude-code.example.test");
  handlers.agent_connector_approve({ requestId: signIn, access: "read_only" });
  agentConnectorMock.continuePendingClient(signIn);
  agentConnectorMock.exchangePendingClient(signIn);
  handlers.agent_connector_issue({ label: "hermes-bot", access: "supervised" });
  agentConnectorMock.addPendingClient("Example assistant");
} else if (outsideAssistantsFixture === "outside-assistants-failed") {
  agentConnectorMock.handlers.agent_connector_set_config({ enabled: true, publicOrigin: null });
  agentConnectorMock.failListener("bind 127.0.0.1:4378: Address already in use");
}

type MockSavedSideChat = import("@/lib/agent-chat/side-chat").SavedSideChat & { parent: string };
const mockSideChats = new Map<string, { timers: number[] }>();
const savedMockSideChats = new Map<string, MockSavedSideChat>();

/** Stream a scripted answer for a `/btw` question: a short "thinking"
 *  pause, then markdown in small chunks, then `turn_completed`. */
function streamMockSideAnswer(sideId: string, question: string, first: boolean): void {
  const chat = mockSideChats.get(sideId);
  const saved = savedMockSideChats.get(sideId);
  if (!chat || !saved) return;
  const turn: MockSavedSideChat["turns"][number] = { question, answer: "", status: "streaming" };
  saved.turns.push(turn);
  const answer = first
    ? `Short answer: it's the **retry loop** in \`sync/worker.ts\`.\n\nFrom what this chat has covered so far:\n\n- The main agent is still refactoring the queue, so nothing here has changed yet.\n- Retries back off from 250 ms up to 8 s, then give up after 6 attempts.\n- Failures are logged once per batch, not per item.\n\n> You asked: _${question.replace(/[_*`]/g, "")}_`
    : `Yes. The same fork keeps the context, so follow-ups like this one don't reach the main chat.\n\n\`\`\`ts\nconst delayMs = Math.min(8000, 250 * 2 ** attempt);\n\`\`\``;
  const chunks = answer.match(/.{1,14}/gs) ?? [answer];
  let at = 700;
  for (const chunk of chunks) {
    chat.timers.push(window.setTimeout(() => {
      turn.answer += chunk;
      emitEvent("agent-chat-side-chat", { side_id: sideId, kind: "delta", text: chunk });
    }, at));
    at += 45;
  }
  chat.timers.push(window.setTimeout(() => {
    turn.status = "done";
    emitEvent("agent-chat-side-chat", { side_id: sideId, kind: "turn_completed", text: answer });
  }, at + 60));
}

// Pull-request watches by thread. In-memory only: the mock has no sweep,
// so a watch stays `active` until stopped.
const prWatches = new Map<string, PrWatchStatus>();

/** `~/x` → the mock home, as the backend's `expand_tilde` does. */
function expandMockTilde(path: string): string {
  if (path === "~") return MOCK_HOME_DIR;
  return path.startsWith("~/") ? `${MOCK_HOME_DIR}${path.slice(1)}` : path;
}

const handlers: Record<string, Handler> = {
  follow_up_providers: () => [
    { id: "claude", label: "Claude", installed: true },
    { id: "codex", label: "Codex", installed: true },
    { id: "opencode", label: "OpenCode", installed: true },
  ],
  follow_up_list: (a) => mockFollowUpRows.get(String(a.parentThreadId ?? "")) ?? [],
  follow_up_start: (a) => mockFollowUpStart(a),
  follow_up_merge_all: (a) => mockFollowUpMergeAll(a),
  ...customAcpMock.handlers,
  ...agentConnectorMock.handlers,
  // Remote delegations start empty. These reads run for every chat pane;
  // falling back to null would display an error in an otherwise healthy chat.
  delegation_list: () => [],
  delegation_grants: () => [],
  get_chatgpt_status: mockChatGptRead,
  get_local_workbench: () => mockLocalWorkbench,
  set_local_workbench: (a) => { mockLocalWorkbench = a.enabled === true; },
  start_chatgpt_login: () => {
    if (mockChatGptStatus.phase === "pending") throw new Error("A sign-in is already in progress.");
    mockChatGptStatus = { ...mockChatGptStatus, phase: "pending", attemptId: randomUUID(), error: null };
    emitEvent("chatgpt-status-changed", null);
    return mockChatGptRead();
  },
  cancel_chatgpt_login: (a) => {
    if (a.attemptId !== mockChatGptStatus.attemptId) throw new Error("This sign-in is no longer active.");
    mockChatGptStatus = { ...mockChatGptStatus, phase: "disconnected", attemptId: null };
    emitEvent("chatgpt-status-changed", null);
    return mockChatGptRead();
  },
  disconnect_chatgpt: () => {
    mockChatGptStatus = { ...mockChatGptStatus, phase: "disconnected", email: null, activeProfileId: null, welcomePending: false };
    emitEvent("chatgpt-status-changed", null);
    return mockChatGptRead();
  },
  acknowledge_chatgpt_welcome: () => {
    mockChatGptStatus.welcomePending = false;
    return mockChatGptRead();
  },
  agent_chat_hooks: (a) => {
    const update = a.update as { action: string; key: string; hash: string; enabled?: boolean } | null;
    if (update) {
      const hook = mockHooks.find((hook) => hook.key === update.key);
      if (!hook || update.hash !== hook.currentHash) throw new Error("This hook changed. Refresh and review it.");
      if (update.action === "trust") hook.trustStatus = "trusted";
      if (update.action === "setEnabled") hook.enabled = update.enabled ?? false;
    }
    return { cwd: a.cwd ?? "/demo", hooks: mockHooks.map((hook) => ({ ...hook })), warnings: [], errors: [] };
  },
  // ── Auth / sync ──
  bootstrap_session: () => ({
    authenticated: !chatGptOnboardingFixture,
    user: chatGptOnboardingFixture ? null : MOCK_USER,
    settings: structuredClone(SYNCED_SETTINGS),
    authMethod: chatGptOnboardingFixture ? null : "github",
    status: chatGptOnboardingFixture ? "signed-out" : "local",
  }),
  refresh_session: () => ({
    authenticated: true,
    user: MOCK_USER,
    settings: structuredClone(SYNCED_SETTINGS),
    authMethod: "github",
    status: "verified",
  }),
  get_sync_status: () => ({ syncAvailable: true, authMethod: "github" }),
  sign_out: () => undefined,
  // Login screen (reachable after Sign out). The browser never calls back,
  // so GitHub sign-in stays pending until it is cancelled or times out. An
  // address starting with "unverified" reproduces the not-verified state.
  start_oauth_flow: () => undefined,
  signin_email: (a) => {
    if (String(a.email ?? "").startsWith("unverified")) {
      throw "Email not verified";
    }
    return { user: MOCK_USER, token: "mock-token", expires_at: "2099-01-01T00:00:00Z" };
  },
  signup_email: () => undefined,
  forgot_password: () => undefined,
  resend_verification_email: () => undefined,
  skills_sync_status: () => ({ state: "idle", lastSyncAtMillis: null }),
  // ── Usage ──
  // `tzOffsetMinutes` is accepted and ignored: the fixture derives its
  // buckets from the local `Date` already, so it is local by construction.
  usage_summary: (args: Args) => withAccountUsage(mockUsageSummary(String(args.period ?? "7d"))),
  usage_export_csv: (args: Args) =>
    mockUsageExportCsv(String(args.period ?? "7d")),
  // The dev mock has no provider history to read; report a plausible scan. The
  // footer's session count comes from the summary, not from here.
  usage_scan_provider_history: () => ({
    files_scanned: 34,
    sessions_found: 12,
    rows_updated: 0,
    reimported: false,
  }),
  // Plan limits as a direct read would report them: Claude and Codex
  // answer, after a short delay like the real CLI spawn.
  usage_refresh_quota: async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const now = Date.now();
    return {
      quota: { ...mockUsageQuota(now), ...mockAccountQuota(now) },
      statuses: [
        { provider: "claude", outcome: "ok" },
        { provider: "claude@claude-work-3f9a1c", outcome: "ok" },
        { provider: "codex", outcome: "ok" },
        { provider: "codex@codex-side-project-8b2e40", outcome: "failed", message: "Not signed in. Sign in from Settings → Providers." },
      ],
      refreshed_at_ms: now,
    };
  },
  usage_price_overrides: () => mockUsagePriceOverrides(),
  usage_set_price_override: (args: Args) =>
    mockSetUsagePriceOverride(
      String(args.model ?? ""),
      (args.price as Parameters<typeof mockSetUsagePriceOverride>[1]) ?? null,
    ),

  skills_sync_now: () => ({
    pushedCount: 0,
    pulledCount: 0,
    conflictCount: 0,
    errorCount: 0,
  }),

  // ── Browser pane ──
  //
  // The mock has no Rust browser bridge, so the pane stays in its
  // connecting/retry state. Use tauri:dev to exercise a live browser stream.
  start_browser_stream: () => "ws://127.0.0.1:9777",
  ensure_browser_preset_navigation: () => "completed",
  browser_preset_navigation_status: () => "completed",
  browser_stream_bridge_endpoints: () => ({
    ws_url: "ws://127.0.0.1:9777",
    http_base: "http://127.0.0.1:9777",
  }),
  create_browser_pane: (a) => {
    const loc = findSurfaceForPane(a.paneId);
    if (!loc) throw new Error("Pane is not open");
    const n = ++mockTabSeq;
    const paneId = `pane-mock-browser-${n}`;
    const browserId = `browser-mock-${n}`;
    const url = typeof a.url === "string" ? a.url : "about:blank";
    appState = {
      ...appState,
      browser_sessions: [...appState.browser_sessions, {
        browser_id: browserId, title: "Preview", current_url: url,
        history: [url], history_index: 0, is_loading: false, last_error: null,
      }],
    };
    patchSurface(loc.surface, {
      root: replacePaneNode(loc.surface.root, a.paneId, (found) => ({
        kind: "split", pane_id: `split-mock-browser-${n}`, direction: "horizontal",
        child_sizes: [0.5, 0.5], children: [found, { kind: "browser", pane_id: paneId, browser_id: browserId, title: "Preview" }],
      })),
      active_pane_id: paneId,
    });
    return paneId;
  },
  // Toolbar/viewport/inspector commands shell out to the CLI in the
  // real app; the mock accepts and ignores them.
  agent_browser_run: () => null,
  agent_browser_pending_confirmation: () => null,
  agent_browser_respond_confirmation: () => null,

  // The right-panel deck's browser pane hosts the workspace's ONE agent
  // browser session. The mock mirrors the real
  // command's contract — flip `right_panel_docked`, hand the session back so
  // the pane knows which `cli_session_name` to stream — but there is no
  // pane tree to adopt from here, so the adopt branch has nothing to do.
  dock_browser_in_right_panel: (a) => {
    const workspaceId = a.workspaceId as string;
    const session = appState.agent_browser_sessions.find(
      (abs) => abs.workspace_id === workspaceId,
    );
    // Mirrors `resolve_agent_browser_session`: the session is minted on
    // first use, keyed by workspace, with a name derived from its cwd.
    if (!session) {
      const ws = appState.workspaces.find(
        (w) => w.workspace_id === workspaceId,
      );
      const fresh: AgentBrowserSession = {
        session_id: `agent-browser-${workspaceId}`,
        workspace_id: workspaceId,
        cli_session_name: `devmock-${(ws?.title ?? workspaceId).replace(/\W+/g, "-")}`,
        stream_url: "ws://127.0.0.1:9777",
        current_url: "http://localhost:1420",
        is_active: true,
        pane_id: null,
        browser_id: null,
        user_dismissed: false,
        right_panel_docked: true,
      };
      appState = { ...appState, agent_browser_sessions: [...appState.agent_browser_sessions, fresh] };
      emitAppState();
      return structuredClone(fresh);
    }
    // The deck subscribes by session identity. Publish a new snapshot
    // just as a remote state update would.
    const docked = {
      ...session, pane_id: null, browser_id: null, right_panel_docked: true,
      is_active: true, user_dismissed: false,
    };
    appState = {
      ...appState,
      agent_browser_sessions: appState.agent_browser_sessions.map((s) => s === session ? docked : s),
    };
    emitAppState();
    return structuredClone(docked);
  },
  undock_browser_from_right_panel: (a) => {
    const session = appState.agent_browser_sessions.find(
      (abs) => abs.workspace_id === (a.workspaceId as string),
    );
    if (!session?.right_panel_docked) return null;
    const detached = {
      ...session, right_panel_docked: false, user_dismissed: a.dismissed ? true : session.user_dismissed,
    };
    appState = {
      ...appState,
      agent_browser_sessions: appState.agent_browser_sessions.map((s) => s === session ? detached : s),
    };
    emitAppState();
    return null;
  },

  // ── Core state ──
  get_app_state: () => {
    queueMicrotask(startStressDeltaDriver);
    return appState;
  },
  get_performance_diagnostics: () => ({
    version: 1,
    capacity: 256,
    sample_count: 0,
    timings: [],
  }),
  get_home_dir: () => MOCK_HOME_DIR,
  get_feature_flags: () => FEATURE_FLAGS,
  // Empty by default: plugins never alter a clean core-only UI.
  ...pluginMockHandlers(pushPluginChannel),
  ...platformPluginMockHandlers(),
  ...automationMockHandlers(),
  ...workflowMockHandlers((event) => emitEvent("workflow-changed", event)),
  get_package_format: () =>
    updateMockScenario === "pacman" || updateMockScenario === "other"
      ? updateMockScenario
      : "appimage",

  // ── Settings ──
  get_synced_settings: () => ({ settings: structuredClone(SYNCED_SETTINGS), synced: true }),
  update_synced_settings: (a) => {
    if (a.settings) Object.assign(SYNCED_SETTINGS, structuredClone(a.settings as UserSettings));
    return { settings: structuredClone(SYNCED_SETTINGS), synced: true };
  },
  update_setting: (a) => {
    const section = a.section as keyof UserSettings;
    const key = String(a.key ?? "");
    const target = SYNCED_SETTINGS[section] as unknown as Record<string, unknown> | undefined;
    if (target && key) target[key] = structuredClone(a.value);
    return { settings: structuredClone(SYNCED_SETTINGS), synced: true };
  },
  reset_synced_settings: () => ({ settings: structuredClone(SYNCED_SETTINGS), synced: true }),
  db_get_all_settings: () => ({}),
  // The sidebar's settled shelf. Three settled worktrees so the Devices
  // page's "Sweep N settled" chip has something to offer.
  db_get_ui_state: (a) =>
    a.key === "sidebar.inbox.settled"
      ? JSON.stringify({
          settled: [
            { id: "ws-codemux-auth", at: 1_756_200_000_000 },
            { id: "ws-codemux-sidebar", at: 1_756_100_000_000 },
            { id: "ws-vexis-bench", at: 1_756_000_000_000 },
            ...MANY_PROJECTS_SETTLED,
          ],
          snoozed: [],
          keepActive: [],
          activity: {},
        })
      : null,
  db_set_ui_state: () => undefined,
  db_set_setting: () => undefined,
  db_delete_setting: () => undefined,
  // A few folders "opened before", so the zero-project landings (try
  // `?fixture=session-import`) and the project picker have recents to show.
  // `?agents=none|opencode-only` is a fresh machine: no recent projects either.
  db_get_recent_projects: (a) =>
    agentsFixture === "none" || agentsFixture === "opencode-only"
      ? []
      : MOCK_RECENT_PROJECTS.slice(0, typeof a.limit === "number" ? a.limit : undefined),
  db_add_recent_project: () => undefined,
  // Opening a project (folder picker or a recent row) adds a main-checkout
  // workspace for that folder and returns its id, like the backend.
  create_empty_workspace: (a) => {
    const cwd = String(a.cwd ?? "");
    const existing = appState.workspaces.find((w) => w.cwd === cwd);
    if (existing) return existing.workspace_id;
    const id = `ws-opened-${appState.workspaces.length + 1}`;
    const workspace = buildRestoredWorkspace({
      archive_id: id,
      workspace_id: id,
      title: cwd.split("/").pop() || cwd,
      cwd,
      project_root: cwd,
      project_uid: null,
      workspace_kind: "main",
      worktree_path: null,
      git_branch: "main",
      is_git: true,
      protected: true,
      archived_at: 0,
    });
    workspace.tabs = [];
    workspace.surfaces = [];
    workspace.active_tab_id = "";
    workspace.active_surface_id = "";
    appState = { ...appState, workspaces: [...appState.workspaces, workspace] };
    emitAppState();
    return id;
  },

  // ── File dialogs ──
  // Default: resolve as a cancel (null / empty) like the previous
  // fall-through did. Set the sessionStorage flag below to simulate
  // the Linux "no file picker backend" preflight rejection (issue
  // #95) and visually verify the error toast in the browser:
  //   sessionStorage.setItem("codemux-mock-no-file-picker", "1")
  // `?pick=1` makes the folder picker answer instead: the Add project
  // sheet's location picker gets ~/Code, every other picker a project
  // folder (~/Code/sample-app), so Open and Change can be clicked through.
  pick_folder_dialog: (a) => {
    if (sessionStorage.getItem("codemux-mock-no-file-picker")) {
      return Promise.reject(
        "NO_FILE_PICKER_BACKEND: cannot open a file dialog (dev mock simulation). " +
          "The XDG desktop portal is unavailable and zenity is not installed.",
      );
    }
    if (new URLSearchParams(window.location.search).get("pick") === "1") {
      return a.title === "Projects location"
        ? `${MOCK_HOME_DIR}/Code`
        : `${MOCK_HOME_DIR}/Code/sample-app`;
    }
    return null;
  },
  pick_files_dialog: () => {
    if (sessionStorage.getItem("codemux-mock-no-file-picker")) {
      return Promise.reject(
        "NO_FILE_PICKER_BACKEND: cannot open a file dialog (dev mock simulation). " +
          "The XDG desktop portal is unavailable and zenity is not installed.",
      );
    }
    return [];
  },

  // ── Filesystem listing ──
  // Backs the web-remote path browser (Stage 3b). Serves a small static
  // tree (see `mockListDirectory`) and rejects unknown paths like the real
  // `list_directory` so manual-path validation is exercisable in dev.
  list_directory: (a) => {
    const path = String(a.path ?? "/");
    // No seeded repository keeps GitLab-style templates in a directory,
    // and the generic listing would hand the form a stack of unrelated
    // `.md` files to mistake for one.
    if (path.includes("merge_request_templates")) return [];
    // The seeded recent projects must probe as folders so a recent row opens.
    if (MOCK_RECENT_PROJECTS.some((p) => p.path === path)) return [];
    return mockListDirectory(path, Boolean(a.showHidden));
  },

  // Without a handler the mock returned its `undefined` default and the
  // file-search dialog crashed on `results.map`. Serve a small repo-shaped
  // list so "Open file…" (and the right panel's doc panes) are exercisable
  // in browser dev.
  search_file_names: (a) => {
    const query = String(a.query ?? "").toLowerCase();
    const paths = MOCK_SEARCH_PATHS;
    return query ? paths.filter((p) => p.toLowerCase().includes(query)) : paths;
  },

  // Searches the same synthetic contents `read_file` serves, so opening a
  // hit lands on a line that really holds the match in the mock editor.
  // Mirrors the real command: literal unless `regex`, case-insensitive
  // unless `caseSensitive`, absolute paths, UTF-16 offsets, and a rejected
  // promise for an invalid pattern.
  search_in_files: (a) => {
    const root = String(a.path ?? "");
    const query = String(a.query ?? "");
    if (!query) return [];
    const source = a.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    let pattern: RegExp;
    try {
      pattern = new RegExp(source, a.caseSensitive ? "" : "i");
    } catch (err) {
      return Promise.reject(err instanceof Error ? err.message : String(err));
    }
    const limit = Number(a.maxResults ?? 100);
    const results: Array<Record<string, unknown>> = [];
    for (const rel of MOCK_SEARCH_PATHS) {
      if (rel.endsWith(".png")) continue;
      const lines = mockReadFile(`${root}/${rel}`).split("\n");
      lines.forEach((line, i) => {
        const hit = pattern.exec(line);
        if (!hit || hit[0].length === 0 || results.length >= limit) return;
        results.push({
          file_path: `${root}/${rel}`,
          line_number: i + 1,
          line_content: line,
          match_start: hit.index,
          match_end: hit.index + hit[0].length,
        });
      });
    }
    return results;
  },

  // Enough content for the editor surfaces (main-area tab and the right
  // panel's doc panes) to exercise rendered-vs-raw markdown, soft wrap and
  // copy without a real filesystem.
  // Browser dev has no filesystem; every path "exists" so chat file links
  // stay clickable against the synthetic contents `read_file` fabricates.
  file_exists: () => true,
  file_signature: (a) => mockFileSignature(String(a.path ?? "")),
  write_file: (a) => {
    mockDiskWrite(String(a.path ?? ""), String(a.content ?? ""));
    return null;
  },
  read_file: (a) => {
    const path = String(a.path ?? "");
    lastMockReadPath = path;
    const written = mockDiskFiles.get(path);
    if (written !== undefined) return written.content;
    // Template lookup is a series of speculative reads, and the answer
    // that matters most is "no". `mockReadFile` returns prose for any
    // `.md`, which would make every repository look like it had a
    // template — so the template paths are answered explicitly, and only
    // the seeded root has one.
    if (MOCK_TEMPLATE_PATH_PATTERN.test(path)) {
      return path.startsWith(MOCK_PR_TEMPLATE_ROOT)
        ? MOCK_PR_TEMPLATE
        : Promise.reject(`No such file or directory: ${path}`);
    }
    return mockReadFile(path);
  },

  // ── Theme / appearance ──
  get_current_theme: () => THEME,
  get_omarchy_theme: () => new URLSearchParams(location.search).get("omarchy") === "amber"
    ? { name: "Graphite Amber", scheme: "dark", colors: OMARCHY_AMBER_THEME }
    : new URLSearchParams(location.search).get("omarchy") === "dark"
    ? {
      name: "Tokyo Night", scheme: "dark", colors: OMARCHY_THEME,
      surfaces: { dark_background: "#13141c", selection: "#292e42", muted: "#414868" },
    }
    : null,
  // Repaints the native window behind the webview on the desktop. A browser
  // has no such window, so this is a no-op here — present only to keep the
  // "no handler" warning off the console on every theme change.
  set_window_background: () => null,
  // The desktop reloads its webview natively; the browser tab is the page here.
  reload_interface: () => {
    window.location.reload();
    return null;
  },

  // The Marketplace import panel, without the network. Two hits, and an
  // extension that ships both a light and a dark variant — the case the
  // scheme badge exists for. The variant bodies are real (if tiny) VS Code
  // theme JSONC, so picking one goes through the same parser a paste does.
  vscode_marketplace_search: (args: Args) => {
    const query = String(args.query ?? "").toLowerCase();
    return MOCK_MARKETPLACE_THEMES.filter((theme) =>
      `${theme.display_name} ${theme.publisher}`.toLowerCase().includes(query),
    );
  },
  vscode_marketplace_fetch_themes: (args: Args) =>
    MOCK_MARKETPLACE_VARIANTS[String(args.vsixUrl ?? "")] ?? [],

  // ── Resource monitor ──
  get_resource_metrics: () => resourceMetrics(),

  // ── Agent chat (mocked end-to-end for the seeded chat workspaces) ──
  // start_session echoes back the frontend-minted thread id;
  // send_turn answers with the channel-streamed mock reply.
  // `?agents=none|opencode-only` is a fresh machine: no Hermes profiles either.
  hermes_profiles: () => (agentsFixture === "none" || agentsFixture === "opencode-only" ? [] : ["coding", "research"]).map(id => ({ schema_version: 1, host: "local", installation: "/mock/bin/hermes", root: "/mock/hermes", id, home: `/mock/hermes/profiles/${id}`, identity: `mock-${id}` })),
  hermes_binding: () => null,
  hermes_disconnect: () => null,
  hermes_catalog: (a) => ({ state: "ready", message: null, session: { models: { currentModelId: (a.profile as {id:string}).id === "research" ? "service:research-model" : "service:coding-model", availableModels: [{ modelId: "service:coding-model", name: "Example service · Coding model", description: "Synthetic UI fixture", _meta: {provider:"Example service"} }, { modelId: "service:research-model", name: "Example service · Research model", description: "Synthetic UI fixture", _meta: {provider:"Example service"} }] } } }),
  list_chat_provider_capabilities: (a) =>
    codexCliSignedOutFixture && a.provider === "codex" && !a.accountId
      ? Promise.reject("codex_not_authenticated: Codex is not signed in. Run `codex login`.")
      : ({ ... (a.provider === "claude"
      ? CLAUDE_CAPABILITIES
      : a.provider === "codex"
        ? (serviceTierFixture
          ? CODEX_SERVICE_TIER_CAPABILITIES : CODEX_UTILITY_CAPABILITIES)
        : a.provider === "cursor"
          ? CURSOR_CAPABILITIES
          : a.provider === "grok"
            ? GROK_CAPABILITIES
            : a.provider === "antigravity"
              ? ANTIGRAVITY_CAPABILITIES
            : a.provider === "opencode"
              ? OPENCODE_CAPABILITIES
              : EMPTY_CAPABILITIES), supports_steering: a.provider === "claude" || a.provider === "codex" || a.provider === "opencode" }),
  // Provider commands mirror only surfaces our adapters can execute.
  // Codex actions route to app-server; OpenCode commands use its command API.
  list_chat_slash_commands: (a) =>
    a.provider === "claude"
      ? [
          {
            name: "goal",
            description:
              "Set a goal — keep working until the condition is met",
            argumentHint: "<condition> | resume | clear | status | pause",
          },
          {
            name: "compact",
            description:
              "Clear conversation history but keep a summary in context",
            argumentHint: "<optional summary instructions>",
          },
          {
            name: "clear",
            description: "Clear conversation history and free up context",
            argumentHint: "",
          },
          {
            name: "init",
            description:
              "Initialize a new CLAUDE.md file with codebase documentation",
            argumentHint: "",
          },
          {
            name: "review",
            description: "Review a pull request",
            argumentHint: "",
          },
          {
            name: "security-review",
            description: "Complete a security review of the pending changes",
            argumentHint: "",
          },
          {
            name: "pr-comments",
            description: "Get comments from a GitHub pull request",
            argumentHint: "",
          },
          {
            name: "release-notes",
            description: "View release notes",
            argumentHint: "<version>",
          },
          {
            name: "todos",
            description: "List current todo items",
            argumentHint: "",
          },
          {
            name: "goal",
            description: "Set a standing goal for this thread",
            argumentHint: "<goal text>",
          },
        ]
      : a.provider === "codex"
        ? [
            { name: "compact", description: "Summarize conversation history to free up context", argumentHint: "" },
            { name: "review", description: "Review changes, a branch, a commit, or custom instructions", argumentHint: "[uncommitted | branch <name> | commit <sha> | instructions]" },
          ]
      : a.provider === "opencode"
        ? [
            { name: "compact", description: "Summarize conversation history to free up context", argumentHint: "" },
            { name: "init", description: "Initialize project instructions", argumentHint: "" },
            { name: "test", description: "Run the project test suite", argumentHint: "[test filter]" },
          ]
      : a.provider === "cursor"
          ? [
              // This adapter's catalogue carries a name and description
              // only, and it labels each entry's scope inside the
              // description rather than in a separate field.
              {
                name: "plan-feature",
                description: "Draft an implementation plan (project)",
                argumentHint: "",
              },
              {
                name: "copy-request-id",
                description: "Copy the last request ID to clipboard",
                argumentHint: "",
              },
            ]
          : a.provider === "grok"
            ? [
                {
                  name: "research",
                  description: "Research a topic before editing",
                  argumentHint: "<query>",
                },
              ]
            : // Codex built-ins and OpenCode native commands are not
              // executed by the prompt endpoints our adapters use.
              [],
  list_skills: (a) => {
    const cwd = String(a.projectRoot ?? "");
    const inCodemux = cwd === `${MOCK_HOME_DIR}/projects/codemux`
      || cwd.startsWith(`${MOCK_HOME_DIR}/projects/codemux/`)
      || cwd.startsWith(`${MOCK_HOME_DIR}/.codemux/worktrees/codemux/`);
    return {
      ...MOCK_SKILL_INVENTORY,
      skills: MOCK_SKILL_INVENTORY.skills.filter(
        (skill) => skill.scope !== "project" || inCodemux,
      ),
    };
  },
  agent_chat_list_messages: (a) => mockThreadPayloads(a.threadId as string),
  // Cursor read (Phase 3). The mock's transcripts are generated and
  // stable per thread, so a row id is just "index + 1" within the
  // thread — enough to exercise the frontend's cursor arithmetic and
  // the lazy tool-result path (the stress fixture's tool bodies are
  // deliberately megabyte-scale).
  agent_chat_list_messages_after: (a) => {
    const threadId = a.threadId as string;
    const afterId = (a.afterId as number | null | undefined) ?? 0;
    return mockVisibleThreadRows(threadId).filter((row) => row.id > afterId);
  },
  agent_chat_thread_head_id: (a) => {
    const threadId = a.threadId as string;
    const rows = mockVisibleThreadRows(threadId);
    return rows.length > 0 ? rows[rows.length - 1].id : null;
  },
  // Tail-first cold open: at least the last `limit` rows, widened down to
  // the nearest `user_message` row so the page is whole turns — same
  // contract as `list_agent_chat_messages_tail` in database.rs.
  agent_chat_list_messages_tail: (a) => {
    const threadId = a.threadId as string;
    const limit = Math.max(1, a.limit as number);
    const rows = mockVisibleThreadRows(threadId);
    const total = rows.length;
    if (total <= limit) return { rows, total_rows: total, complete: true };
    let start = -1;
    for (let i = total - limit; i >= 0; i -= 1) {
      if (mockPayloadIsUserMessage(rows[i].payload)) {
        start = i;
        break;
      }
    }
    if (start < 0) return { rows, total_rows: total, complete: true };
    return {
      rows: rows.slice(start),
      total_rows: total,
      complete: start === 0,
    };
  },
  agent_chat_list_messages_before: (a) => {
    const threadId = a.threadId as string;
    const beforeId = a.beforeId as number;
    const limit = Math.max(0, a.limit as number);
    const older = mockVisibleThreadRows(threadId).filter(
      (row) => row.id < beforeId,
    );
    return older.slice(Math.max(0, older.length - limit));
  },
  // The `@` mention popup and `+ → File…/Folder…` browse the project
  // tree. Without these the dev mock's pickers render empty, which
  // makes the mention menu impossible to exercise (and impossible to
  // screenshot) outside a real Tauri build.
  list_project_files: (a) => {
    const query = String(a.query ?? "").toLowerCase();
    const limit = Math.max(1, Math.min(50, Number(a.limit ?? 20)));
    const paths = [
      ".github/workflows/ci.yml",
      "AGENTS.md",
      "src/components/chat/AgentChatPane.tsx",
      "src/components/chat/Composer.tsx",
      "src/components/chat/SlashCommandPopup.tsx",
      "src/lib/agent-chat/session-mentions.ts",
      "src/lib/agent-chat/slash-commands.ts",
      "src/stores/agent-chat-store.ts",
      "src-tauri/src/commands/agent_chat.rs",
      "src-tauri/src/lib.rs",
    ];
    return paths
      .filter((path) => !query || path.toLowerCase().includes(query))
      .slice(0, limit)
      .map((path, index) => ({
        path,
        absolute_path: `${MOCK_HOME_DIR}/projects/codemux/${path}`,
        score: query ? 200 - index : 0,
      }));
  },
  list_project_folders: (a) => {
    const query = String(a.query ?? "").toLowerCase();
    const limit = Math.max(1, Math.min(50, Number(a.limit ?? 20)));
    const folders: Array<[string, number]> = [
      ["src/components/chat", 42],
      ["src/hooks", 18],
      ["src/lib/agent-chat", 57],
      ["src/stores", 12],
      ["src-tauri/src/commands", 24],
    ];
    return folders
      .filter(([path]) => !query || path.toLowerCase().includes(query))
      .slice(0, limit)
      .map(([path, itemCount], index) => ({
        path,
        absolute_path: `${MOCK_HOME_DIR}/projects/codemux/${path}`,
        score: query ? 200 - index : 0,
        item_count: itemCount,
      }));
  },
  agent_chat_get_tool_result_image: (a) => {
    const payload = mockFullPayloadById.get(a.rowId as number);
    if (payload == null) throw new Error(`not_found: row ${a.rowId}`);
    const content: unknown = JSON.parse(payload).item.content;
    const pointer = a.pointer as string;
    if (!toolResultImagePointers(content).some((image) => image.pointer === pointer)) {
      throw new Error("validation_error: invalid image pointer");
    }
    const entry = pointer === "" ? content : pointer.slice(1).split("/").reduce<unknown>((value, token) =>
      value != null && typeof value === "object" ? Reflect.get(value, token) : undefined, content);
    const image = extractToolResultImages(entry)[0];
    if (!image) throw new Error("validation_error: image missing");
    return { src: image.src, local: false };
  },
  agent_chat_get_tool_result: (a) => {
    const payload = mockFullPayloadById.get(a.rowId as number);
    if (payload == null) throw new Error(`not_found: row ${a.rowId}`);
    return payload;
  },
  // Return one record for the seeded thread so the pane can resolve the
  // D2 session-start marker's `created_at` (and the SessionSelector
  // dropdown has an entry). `created_at` is "now" so the marker reads
  // "Today · HH:MM" like the design. Also covers the three `/workflow`
  // demo threads, keyed by the requesting workspace id.
  agent_chat_list_sessions: (a) => {
    const workspaceId = a.workspaceId as string | undefined;
    const workflowEntry = Object.entries(WORKFLOW_THREAD_WORKSPACE).find(
      ([, loc]) => loc.workspaceId === workspaceId,
    );
    const forks = [...mockForkRecords.values()]
      .filter((record) => record.workspace_id === (workspaceId ?? "ws-codemux-chat"))
      .reverse();
    if (workflowEntry) {
      const record = mockWorkflowSessionRecord(workflowEntry[0]);
      return record ? [...forks, record] : forks;
    }
    if (forks.length > 0 && workspaceId !== "ws-codemux-chat") return forks;
    return [
      ...forks,
      {
        thread_id: MOCK_CHAT_THREAD_ID,
        sdk_session_id: "sdk-mock-chat",
        workspace_id: "ws-codemux-chat",
        cwd: `${MOCK_HOME_DIR}/projects/codemux`,
        provider: "codex",
        title: "agent-chat-demo",
        created_at: new Date().toISOString(),
        last_active_at: new Date().toISOString(),
        model: "gpt-5.4",
        effort: null,
        context_window: null,
        permission_mode: "danger-full-access",
      },
    ];
  },
  // Provider-neutral `@session:` picker fixture. Two source chats share the
  // main demo workspace: one in the current checkout and one in a worktree,
  // making grouping, provider labels, filtering, and the handoff chip easy to
  // verify under `npm run dev`.
  agent_chat_list_session_mentions: (a) => {
    if (a.workspaceId !== "ws-codemux-chat") return [];
    const excluded = String(a.excludeThreadId ?? "");
    return [
      {
        thread_id: "mock-session-codex-auth",
        workspace_id: "ws-codemux-chat",
        cwd: `${MOCK_HOME_DIR}/projects/codemux`,
        provider: "codex",
        title: "Harden workspace authentication",
        last_active_at: new Date(Date.now() - 8 * 60_000).toISOString(),
        preview:
          "Implemented token rotation and isolated the remaining failing refresh test.",
        message_count: 18,
      },
      {
        thread_id: "mock-session-cursor-rehydrate",
        workspace_id: "ws-codemux-chat",
        cwd: `${MOCK_HOME_DIR}/projects/codemux`,
        provider: "cursor",
        title:
          "Can you analyze the codebase and figure out when taking a screenshot the continue prompt flickers",
        last_active_at: new Date(Date.now() - 14 * 60_000).toISOString(),
        preview:
          "Root-caused it to frontend state rehydration, not the agent run actually stopping.",
        message_count: 9,
      },
      {
        thread_id: "mock-session-claude-index",
        workspace_id: "ws-codemux-chat",
        cwd: `${MOCK_HOME_DIR}/.codemux/worktrees/codemux/search-index`,
        provider: "claude",
        title: "Conversation search indexing",
        last_active_at: new Date(Date.now() - 52 * 60_000).toISOString(),
        preview:
          "The FTS migration is complete; next step is validating ranked snippets in the palette.",
        message_count: 27,
      },
    ].filter((session) => session.thread_id !== excluded);
  },
  agent_chat_get_session_context: (a) => {
    const threadId = String(a.threadId ?? "");
    const sessions: Record<string, Record<string, unknown>> = {
      "mock-session-codex-auth": {
        thread_id: threadId,
        workspace_id: "ws-codemux-chat",
        cwd: `${MOCK_HOME_DIR}/projects/codemux`,
        provider: "codex",
        title: "Harden workspace authentication",
        last_active_at: new Date(Date.now() - 8 * 60_000).toISOString(),
        content:
          "## Goal\nHarden workspace authentication and add token rotation.\n\n## Current state\nToken rotation is implemented; one refresh-path test remains isolated.\n\n## Changes and evidence\n- Added bounded refresh-token replacement.\n- Invalidated the previous token after a successful exchange.\n\n## Tests and results\nThe authentication suite passes except for the isolated refresh race.\n\n## Next steps\nFix the delayed refresh assertion and rerun the focused suite.",
        message_count: 18,
        included_message_count: 18,
        truncated: false,
        handoff_kind: "summary",
        summary_cached: false,
        summary_error: null,
        summarizer_provider: "codex",
        summarizer_model: "gpt-5.6-luna",
        summarizer_effort: "low",
        revision_message_id: 118,
        full_history_available: true,
      },
      "mock-session-cursor-rehydrate": {
        thread_id: threadId,
        workspace_id: "ws-codemux-chat",
        cwd: `${MOCK_HOME_DIR}/projects/codemux`,
        provider: "cursor",
        title:
          "Can you analyze the codebase and figure out when taking a screenshot the continue prompt flickers",
        last_active_at: new Date(Date.now() - 14 * 60_000).toISOString(),
        content:
          "## Goal\nExplain why the continue prompt flickers while a screenshot is taken.\n\n## Current state\nRoot-caused to frontend state rehydration, not the agent run stopping.\n\n## Next steps\nBound the interim turn hold to the current prompt.",
        message_count: 9,
        included_message_count: 9,
        truncated: false,
        handoff_kind: "summary",
        summary_cached: true,
        summary_error: null,
        summarizer_provider: "codex",
        summarizer_model: "gpt-5.6-luna",
        summarizer_effort: "low",
        revision_message_id: 91,
        full_history_available: true,
      },
      "mock-session-claude-index": {
        thread_id: threadId,
        workspace_id: "ws-codemux-chat",
        cwd: `${MOCK_HOME_DIR}/.codemux/worktrees/codemux/search-index`,
        provider: "claude",
        title: "Conversation search indexing",
        last_active_at: new Date(Date.now() - 52 * 60_000).toISOString(),
        content:
          "User:\nBuild durable conversation search.\n\nAssistant:\nThe FTS migration is complete; validate ranked snippets next.",
        message_count: 27,
        included_message_count: 27,
        truncated: false,
        handoff_kind: "summary",
        summary_cached: true,
        summary_error: null,
        summarizer_provider: "codex",
        summarizer_model: "gpt-5.6-luna",
        summarizer_effort: "low",
        revision_message_id: 227,
        full_history_available: true,
      },
    };
    const context = sessions[threadId];
    if (!context || a.workspaceId !== "ws-codemux-chat") {
      throw new Error(`conversation_not_found: ${threadId}`);
    }
    return context;
  },
  agent_chat_search: (a) => {
    const query = String(a.query ?? "")
      .trim()
      .toLocaleLowerCase();
    const workspaceIds = new Set(
      (a.workspaceIds as string[] | undefined) ?? [],
    );
    const limit = Math.max(1, Math.min(50, Number(a.limit ?? 12)));
    if (!query || workspaceIds.size === 0) return [];
    const mainRecord = {
      thread_id: MOCK_CHAT_THREAD_ID,
      workspace_id: "ws-codemux-chat",
      cwd: `${MOCK_HOME_DIR}/projects/codemux`,
      provider: "claude",
      title: "agent-chat-demo",
    };
    const records = [
      mainRecord,
      ...Object.keys(WORKFLOW_THREAD_WORKSPACE)
        .map((threadId) => mockWorkflowSessionRecord(threadId))
        .filter((record): record is Record<string, unknown> => !!record)
        .map((record) => ({
          thread_id: String(record.thread_id),
          workspace_id: String(record.workspace_id),
          cwd: String(record.cwd),
          provider: String(record.provider),
          title: String(record.title),
        })),
    ];
    const results: Array<Record<string, unknown>> = [];
    for (const record of records) {
      if (!workspaceIds.has(record.workspace_id)) continue;
      const titleMatches = record.title.toLocaleLowerCase().includes(query);
      if (titleMatches) {
        results.push({
          message_id: null,
          thread_id: record.thread_id,
          workspace_id: record.workspace_id,
          cwd: record.cwd,
          provider: record.provider,
          session_title: record.title,
          role: "title",
          turn_id: null,
          snippet: record.title,
          created_at: new Date().toISOString(),
        });
      }
      // Production prefers one title row over repeating content hits from
      // that same conversation in the limited palette group.
      if (titleMatches) continue;
      // Search raw persisted payloads and stop as soon as the palette cap is
      // satisfied. Going through `mockThreadRows` would eagerly shape every
      // row in the 520-turn virtualization fixture (including every tool
      // result) just to find the first few prose hits, freezing the dev UI on
      // its first search even though the real SQLite FTS lookup is bounded.
      const payloads = mockThreadPayloads(record.thread_id);
      const firstCreatedAt = Date.now() - payloads.length * 725;
      for (let sourceIndex = 0; sourceIndex < payloads.length; sourceIndex++) {
        const payload = payloads[sourceIndex];
        let envelope: Record<string, unknown>;
        try {
          envelope = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          continue;
        }
        let role: "user" | "assistant" | null = null;
        let text = "";
        if (envelope.type === "user_message") {
          role = "user";
          text = String(envelope.text ?? "");
        } else if (
          envelope.type === "item_completed" &&
          !envelope.subagent_id
        ) {
          const item = envelope.item as Record<string, unknown> | undefined;
          if (item?.kind === "assistant_text") {
            role = "assistant";
            text = String(item.text ?? "");
          }
        }
        const matchAt = text.toLocaleLowerCase().indexOf(query);
        if (!role || matchAt < 0) continue;
        const from = Math.max(0, matchAt - 48);
        const to = Math.min(text.length, matchAt + query.length + 90);
        results.push({
          message_id: sourceIndex + 1,
          thread_id: record.thread_id,
          workspace_id: record.workspace_id,
          cwd: record.cwd,
          provider: record.provider,
          session_title: record.title,
          role,
          turn_id:
            role === "assistant"
              ? String(envelope.turn_id ?? "") || null
              : null,
          snippet: `${from > 0 ? "… " : ""}${text.slice(from, to)}${to < text.length ? " …" : ""}`,
          created_at: new Date(
            firstCreatedAt + sourceIndex * 725,
          ).toISOString(),
        });
        if (results.length >= limit) return results.slice(0, limit);
      }
      if (results.length >= limit) break;
    }
    return results.slice(0, limit);
  },
  agent_chat_scan_local_sessions: () => ({ sessions: mockLocalSessions.map((s) => ({ ...s })), warnings: [] }),
  agent_chat_import_local_sessions: (a) => {
    const ids = Array.isArray(a.sourceIds) ? a.sourceIds as string[] : [];
    const imported: { source_id: string; thread_id: string; workspace_id: string }[] = [];
    let skipped = 0;
    for (const sourceId of ids) {
      const session = mockLocalSessions.find((s) => s.source_id === sourceId);
      if (!session || session.already_imported) { skipped++; continue; }
      const threadId = `mock-imported-${mockImportedRecords.size + 1}`;
      let workspace = appState.workspaces.find((w) => w.cwd === session.cwd);
      const built = buildRestoredWorkspace({ archive_id: threadId, workspace_id: `ws-${threadId}`, title: session.title, cwd: session.cwd, project_root: session.cwd, project_uid: null, workspace_kind: "main", worktree_path: null, git_branch: null, is_git: false, protected: true, archived_at: 0 });
      const root = built.surfaces[0].root;
      if (root.kind === "agent_chat") { root.thread_id = threadId; root.provider = session.provider; }
      if (workspace) {
        workspace = { ...workspace, surfaces: [...workspace.surfaces, ...built.surfaces], tabs: [...workspace.tabs, ...built.tabs] };
        appState = { ...appState, workspaces: appState.workspaces.map((w) => w.workspace_id === workspace!.workspace_id ? workspace! : w) };
      } else {
        workspace = built;
        appState = { ...appState, workspaces: [...appState.workspaces, built] };
      }
      mockImportedRecords.set(threadId, { thread_id: threadId, imported_from: sourceId, sdk_session_id: null, workspace_id: workspace.workspace_id, cwd: session.cwd, provider: session.provider, title: session.title, created_at: session.last_active_at, last_active_at: session.last_active_at, model: null, effort: null, context_window: null, permission_mode: null });
      mockImportedPayloads.set(threadId, [
        JSON.stringify({ type: "user_message", thread_id: threadId, client_nonce: `${threadId}-user`, turn_id: `${threadId}-turn`, text: `Please help with ${session.title.toLowerCase()}. This is a synthetic conversation.` }),
        JSON.stringify({ type: "item_completed", thread_id: threadId, turn_id: `${threadId}-turn`, item: { kind: "assistant_text", id: `${threadId}-answer`, text: "Reviewed the synthetic example and captured the next steps." } }),
        JSON.stringify({ type: "turn_completed", thread_id: threadId, turn_id: `${threadId}-turn`, status: { kind: "success" }, usage: null }),
      ]);
      session.already_imported = true;
      imported.push({ source_id: sourceId, thread_id: threadId, workspace_id: workspace.workspace_id });
    }
    emitAppState();
    return { imported, skipped, warnings: [] };
  },
  agent_chat_open_search_result: (a) => {
    const threadId = String(a.threadId ?? "");
    const location = findChatPaneLocation(threadId);
    if (!location) throw new Error(`not_found: mock chat session ${threadId}`);
    const tab = location.workspace.tabs.find(
      (candidate) => candidate.surface_id === location.surface.surface_id,
    );
    // Keep the old snapshot intact so selectors can observe sender navigation
    // when it stays inside the current workspace.
    replaceWorkspace(location.workspace.workspace_id, (workspace) => ({
      active_surface_id: location.surface.surface_id,
      active_tab_id: tab?.tab_id ?? workspace.active_tab_id,
      surfaces: workspace.surfaces.map((surface) => surface.surface_id === location.surface.surface_id
        ? { ...surface, active_pane_id: location.paneId } : surface),
    }));
    appState = { ...appState, active_workspace_id: location.workspace.workspace_id };
    emitAppState();
    return {
      pane_id: location.paneId,
      workspace_id: location.workspace.workspace_id,
    };
  },
  // Restart-resume seed (design F): the pane's mount-seed effect fetches
  // this to restore picker config + resume cursor. Return a plausible
  // record for the seeded thread so `npm run dev` rehydrates the pickers;
  // any other thread has no persisted row yet.
  agent_chat_get_session: (a) => {
    const threadId = a.threadId as string;
    if (mockImportedRecords.has(threadId)) return mockImportedRecords.get(threadId);
    if (mockForkRecords.has(threadId)) return mockForkRecords.get(threadId);
    // A delegated child's row holds what the backend wrote at hand-off:
    // the requested model and effort, the task title, full access.
    const delegated = mockDelegatedChild(threadId);
    if (delegated || ((delegationScenario || workspaceScenario) && threadId === MOCK_CHAT_THREAD_ID)) {
      const provider = delegated?.provider ?? "claude";
      return {
        thread_id: threadId,
        sdk_session_id: `sdk-${threadId}`,
        workspace_id: "ws-codemux-chat",
        cwd: `${MOCK_HOME_DIR}/projects/codemux`,
        provider,
        title: delegated?.title ?? "agent-chat-demo",
        created_at: new Date().toISOString(),
        last_active_at: new Date().toISOString(),
        model: delegated ? delegated.model : "claude-opus-4-8",
        effort: delegated?.effort ?? null,
        context_window: null,
        permission_mode: provider === "codex" ? "danger-full-access" : "bypassPermissions",
      };
    }
    if (threadId === MOCK_CHAT_THREAD_ID || threadId === MOCK_SECOND_CHAT_THREAD_ID) {
      return {
        thread_id: threadId,
        sdk_session_id: threadId === MOCK_SECOND_CHAT_THREAD_ID ? "sdk-mock-chat-second" : "sdk-mock-chat",
        workspace_id: "ws-codemux-chat",
        cwd: `${MOCK_HOME_DIR}/projects/codemux`,
        provider: "codex",
        title: threadId === MOCK_SECOND_CHAT_THREAD_ID ? "Parser review" : "agent-chat-demo",
        created_at: new Date().toISOString(),
        last_active_at: new Date().toISOString(),
        model: "gpt-5.4",
        effort: null,
        context_window: null,
        permission_mode: "danger-full-access",
      };
    }
    if (threadId === MOCK_SUGGESTED_CHILD_THREAD_ID) {
      // The row `follow_up_start` writes for the demo's started suggestion.
      return {
        thread_id: threadId,
        sdk_session_id: `sdk-${threadId}`,
        workspace_id: "ws-codemux-suggested-child",
        cwd: `${MOCK_HOME_DIR}/.codemux/worktrees/codemux/add-refresh-retry-tests`,
        provider: "codex",
        title: "Add refresh retry tests",
        created_at: new Date().toISOString(),
        last_active_at: new Date().toISOString(),
        model: "gpt-5.6-luna",
        effort: "medium",
        context_window: null,
        permission_mode: "danger-full-access",
      };
    }
    return mockWorkflowSessionRecord(threadId);
  },
  // DB-only config persist (design G). The mock has no SQLite, so this
  // is a no-op — the demo pane keeps its in-memory slice values.
  agent_chat_update_session_config: () => undefined,
  // ── Image staging (attach-time upload; Bug 1 fix) ──
  //
  // The remote bridge uploads JSON. The native raw-body variant is
  // dispatched in `invoke` below. Both use the same in-memory staging area.
  agent_chat_stage_image: (a) => {
    if (typeof a.bytes_base64 !== "string" || typeof a.media_type !== "string") {
      throw new Error("Missing image data or media type");
    }
    return mockStageImage(Uint8Array.from(atob(a.bytes_base64), (char) => char.charCodeAt(0)), a.media_type);
  },
  // `agent_chat_read_image` serves bytes
  // straight back so the hydrated-style fs-path render path (which routes
  // through `readChatImage` in the browser, where `convertFileSrc` is the
  // identity → the `<img>` 404s) still resolves an image end-to-end.
  agent_chat_read_image: (a) => {
    const entry = stagedImages.get(String(a.path));
    // Seeded conversation-owned copies (kept reply images) read back as the
    // preview PNG, like a staged upload.
    if (!entry && String(a.path).startsWith(`${MOCK_CHAT_IMAGES_ROOT}/`)) {
      return mockPreviewImageBytes();
    }
    if (!entry) throw new Error(`[dev mock] no staged image at ${a.path}`);
    return {
      bytes: Array.from(entry.bytes),
      media_type: entry.mediaType,
    };
  },
  // Local screenshot links use the same browser fallback as persisted chat
  // attachments. The mock returns its seeded preview PNG for any accepted
  // path so the real card + lightbox can be visually exercised without host
  // filesystem access from the browser origin.
  agent_chat_read_local_image: (a) => {
    if (MOCK_REMOVED_LOCAL_IMAGES.has(String(a.path))) {
      throw new Error(`failed to resolve local image: ${a.path} was removed`);
    }
    return mockPreviewImageBytes();
  },
  agent_chat_discard_staged_image: (a) => {
    stagedImages.delete(String(a.path));
    return undefined;
  },
  // MCP warmup is a real background prime in the app; the mock has no MCP
  // host, so this is a no-op that returns immediately.
  agent_chat_prime_mcp: () => undefined,
  // Provider runtime health probe. Healthy by default; QA can inject a
  // failure via `window.__codemuxChatMock.setProviderHealth(...)` to
  // exercise the chat surfaces' provider status banner.
  // Opt-in fixture: ?providerUpdate=mise (or npm/manual/error), never real installers.
  agent_chat_provider_update_check: (a) => ({
    provider: a.provider, installed_version: "0.157.0", latest_version: "0.158.0",
    available: !!new URLSearchParams(location.search).get("providerUpdate"),
    manager: new URLSearchParams(location.search).get("providerUpdate") === "npm" ? "npm" : "Omarchy · mise",
    can_update: new URLSearchParams(location.search).get("providerUpdate") !== "manual",
    message: "Update this CLI with the package manager that installed it, then restart Codemux.",
  }),
  agent_chat_provider_update: async (a) => {
    await new Promise(resolve => setTimeout(resolve, 1800));
    if (new URLSearchParams(location.search).get("providerUpdate") === "error") throw new Error("Update failed: the package registry could not be reached. Check your connection and try again.");
    return { provider: a.provider, installed_version: "0.158.0", latest_version: "0.158.0", available: false, manager: "Omarchy · mise", can_update: true, message: null };
  },
  // Settings → Updates. `?updateAll=doubleFail` makes an installer fail and
  // its subsequent status check lose the connection.
  provider_updates_local: () => mockLocalProviders.map((p) => ({ ...p })),
  provider_updates_device: (a) => {
    const hostId = Number(a.hostId);
    const host = mockHosts.find((h) => h.id === hostId);
    if (mockDeviceRefreshFailures.has(hostId)) {
      return { host_id: hostId, helper_version: null, running_version: null, serve_alive: null, app_version: "0.24.0", providers: null, error: "SSH connection timed out" };
    }
    if (!host || hostId === 1) {
      return { host_id: hostId, helper_version: null, running_version: null, serve_alive: null, app_version: "0.24.0", providers: null, error: `couldn't connect to ${host?.name ?? "the device"} over SSH` };
    }
    const device = mockDeviceProviders.get(hostId)!;
    return { host_id: hostId, helper_version: device.helper, running_version: device.running, serve_alive: true, app_version: "0.24.0", providers: device.providers.map((p) => ({ ...p })), error: null };
  },
  provider_update_local: async (a) => {
    await new Promise((resolve) => setTimeout(resolve, 1600));
    const local = mockLocalProviders.find((p) => p.provider === a.provider)!;
    Object.assign(local, { installed_version: local.latest_version, available: false });
    return { ...local };
  },
  provider_update_device: async (a) => {
    await new Promise((resolve) => setTimeout(resolve, 1600));
    const scenario = new URLSearchParams(location.search).get("updateAll");
    if ((scenario === "fail" || scenario === "doubleFail") && a.provider === "opencode") {
      if (scenario === "doubleFail") mockDeviceRefreshFailures.add(Number(a.hostId));
      throw new Error("npm exited with exit status: 1: EACCES: permission denied, rename '/usr/lib/node_modules/opencode-ai'");
    }
    const device = mockDeviceProviders.get(Number(a.hostId))!;
    const report = device.providers.find((p) => p.provider === a.provider)!;
    Object.assign(report, { installed_version: report.latest_version, available: false });
    return { ...report };
  },
  device_helper_update: async (a) => {
    await new Promise((resolve) => setTimeout(resolve, 1400));
    const device = mockDeviceProviders.get(Number(a.hostId))!;
    const from = device.helper;
    device.helper = "0.24.0";
    return {
      host_id: a.hostId,
      status: "upgraded",
      from,
      to: "0.24.0",
      message: "An already running headless service keeps its previous version until restarted.",
    };
  },
  // Opens the sign-in terminal tab like the backend, then treats the
  // sign-in as done: the next probe (Re-check, window focus, or a send)
  // reports ready, which is the recovery path QA needs to see.
  open_provider_login_terminal: (a) => {
    const tabId = handlers.create_tab({ workspaceId: a.workspaceId, kind: "terminal" });
    const ws = findWorkspace(a.workspaceId);
    const tab = ws?.tabs.find((t) => t.tab_id === tabId);
    if (tab) tab.title = "Sign in";
    delete mockProviderHealth[String(a.provider) as MockProviderKind];
    emitAppState();
    return undefined;
  },
  // Types the install command like the backend (nothing runs), then treats
  // the user as having pressed Enter: the next probe finds the agent
  // installed, and still signed out where it needs an account.
  open_provider_install_terminal: (a) => {
    const tabId = handlers.create_tab({ workspaceId: a.workspaceId, kind: "terminal" });
    const ws = findWorkspace(a.workspaceId);
    const tab = ws?.tabs.find((t) => t.tab_id === tabId);
    if (tab) tab.title = "Install";
    const provider = String(a.provider) as MockProviderKind;
    const login = provider === "claude" ? "claude auth login" : provider === "codex" ? "codex login" : null;
    if (login) {
      mockProviderHealth[provider] = { provider, status: "error", installed: true, message: `Not signed in. Run \`${login}\`.`, version: "0.0.0-mock", login_command: login };
    } else {
      delete mockProviderHealth[provider];
    }
    emitAppState();
    return undefined;
  },
  agent_chat_provider_health: async (a) => {
    const provider = String(a.provider) as MockProviderKind;
    // `?probeDelay=<ms>` holds every answer back, to see the landing while
    // the first probes are still out.
    const delay = Number(new URLSearchParams(location.search).get("probeDelay") ?? 0);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    return (
      mockProviderHealth[provider] ?? {
        provider,
        status: "ready",
        installed: true,
        message: null,
        version: "0.0.0-mock",
        auth_label: MOCK_AUTH_LABELS[provider] ?? null,
      }
    );
  },
  // Claims the pane BEFORE "spawning", exactly as the backend does.
  // Several clients share one snapshot, so a pane already bound to a
  // different thread means somebody else won the race: refuse without
  // starting anything and hand back the winning binding so the loser
  // can adopt it. `expectedThread` lets a client that already owns the
  // pane re-start it under a new thread id (restart, provider handoff,
  // resume, New Chat).
  agent_chat_start_session: (a) => {
    const threadId = (a.input as { thread_id: string }).thread_id;
    if (a.provider === "acp") customAcpMock.start(a.input as { thread_id: string; cwd: string; model: string | null; extra?: unknown });
    const expectedThread =
      typeof a.expectedThread === "string" ? a.expectedThread : null;
    const pane = findChatPaneNode(a.paneId);
    if (pane) {
      const bound = pane.thread_id;
      if (bound && bound !== threadId && bound !== expectedThread) {
        throw new Error(
          JSON.stringify({
            kind: "pane_already_bound",
            pane_id: pane.pane_id,
            thread_id: bound,
            provider: pane.provider ?? "claude",
          }),
        );
      }
      pane.thread_id = threadId;
      emitAppState();
    }
    return threadId;
  },
  agent_chat_send_turn: (a) => {
    const input = a.input as AgentChatSendTurnInput;
    const threadId = input.thread_id;
    if (
      sessionImportFixture && mockImportedRecords.has(threadId) &&
      new URLSearchParams(window.location.search).get("resume") === "missing"
    ) {
      throw new Error("local_import_resume_failed: The original transcript could not be found on this computer.");
    }
    const canSteer = a.provider === "claude" || a.provider === "codex" || a.provider === "opencode";
    const autoSteer = input.delivery === "auto" && canSteer && a.provider !== "opencode";
    if (chatActiveTurns.has(threadId) && (input.delivery === "steer" || autoSteer)) {
      if (!canSteer) throw new Error("Safe steering is unavailable for this provider.");
      const turnId = chatActiveTurns.get(threadId)!;
      emitChatEvent(threadId, { type: "user_message", thread_id: threadId, text: input.display_text ?? input.text, client_nonce: input.client_nonce ?? undefined, steered_turn_id: turnId, input_intent:"steer",message_id:input.client_nonce ?? undefined,created_by:"user",creation_source:"desktop" });
      return { turn_id: turnId, queued_id: null, steered: true };
    }
    // Queue-while-busy, mirroring the real provider: a send during an
    // active turn parks in the FIFO queue and renders greyed-out.
    if (chatActiveTurns.has(threadId)) {
      const queuedId = `mock-queued-${++mockQueuedSeq}`;
      const q = chatQueues.get(threadId) ?? [];
      q.push({
        queuedId,
        text: input.text,
        clientNonce: input.client_nonce ?? null,
      });
      chatQueues.set(threadId, q);
      emitChatEvent(threadId, {
        type: "turn_queued",
        thread_id: threadId,
        queued_id: queuedId,
        client_nonce: input.client_nonce ?? null,
        text: input.text,
      });
      if (input.delivery === "interrupt") {
        const item = q.pop()!;
        q.unshift(item);
        interruptMockChatTurn(threadId);
        drainChatQueue(threadId);
      }
      return { turn_id: "", queued_id: queuedId };
    }
    // A prompt mentioning background work replays the yield-and-resume
    // lifecycle (interim turn ends) instead of the plain streaming reply.
    const turnId = /\bbackground\b/i.test(input.text)
      ? streamMockBackgroundWait(threadId)
      : /\bwork log\b/i.test(input.text)
        ? streamMockWorkLog(threadId)
        : streamMockChatReply(threadId);
    return { turn_id: turnId, queued_id: null };
  },
  agent_chat_cancel_queued_turn: (a) => {
    const { threadId, queuedId } = a as {
      threadId: string;
      queuedId: string;
    };
    const q = chatQueues.get(threadId);
    let removed = false;
    if (q) {
      const idx = q.findIndex((e) => e.queuedId === queuedId);
      if (idx >= 0) {
        q.splice(idx, 1);
        removed = true;
        emitChatEvent(threadId, {
          type: "queued_turn_cancelled",
          thread_id: threadId,
          queued_id: queuedId,
        });
      }
    }
    return removed;
  },
  agent_chat_send_queued_turn_now: (a) => {
    const { threadId, queuedId, delivery } = a as {
      threadId: string;
      queuedId: string;
      delivery?: string;
    };
    const q = chatQueues.get(threadId);
    const idx = q ? q.findIndex((e) => e.queuedId === queuedId) : -1;
    // Unknown / already-dispatched id — idempotent no-op, matching the
    // real backend.
    if (!q || idx < 0) return undefined;
    if (delivery === "steer" && chatActiveTurns.has(threadId)) {
      if (a.provider !== "claude" && a.provider !== "codex" && a.provider !== "opencode") throw new Error("Safe steering is unavailable for this provider.");
      const [item] = q.splice(idx, 1);
      emitChatEvent(threadId, { type: "queued_turn_dispatched", thread_id: threadId, queued_id: queuedId, text: item.text, turn_id: chatActiveTurns.get(threadId)!, steered: true });
      return undefined;
    }
    // Promote the item to the front of the queue so the drain dispatches
    // it next (mirrors `promote_queued_to_front`).
    if (idx > 0) {
      const [item] = q.splice(idx, 1);
      q.unshift(item);
    }
    // Soft-interrupt the active turn (if any); either way, drain the
    // now-front item out immediately.
    interruptMockChatTurn(threadId);
    drainChatQueue(threadId);
    return undefined;
  },
  // Returns whether the interrupt reached a LIVE turn, matching the real
  // command: `true` emits the provider's own `ready` settlement (which
  // `interruptMockChatTurn` does), `false` tells the pane nothing was
  // running so it has to settle itself.
  // Usage-limit resume: the real backend builds and sends the resume turn
  // itself, so it reaches the pane only as a fanned-out user message.
  agent_chat_resume_after_usage_limit: (a) => {
    const { threadId } = a as { threadId: string };
    emitChatEvent(threadId, {
      type: "user_message",
      thread_id: threadId,
      text: "Continue from where you stopped; the usage limit has reset.",
    });
    streamMockChatReply(threadId);
    return undefined;
  },
  agent_chat_cancel_usage_resume: (a) => {
    const { threadId } = a as { threadId: string };
    emitChatEvent(threadId, {
      type: "usage_resume_cancelled",
      thread_id: threadId,
      reason: "cancelled",
    });
    return undefined;
  },
  agent_chat_interrupt_turn: (a) => {
    const { threadId } = a as { threadId: string };
    // Before touching the provider, the backend reads the interrupt as
    // "stop this task quietly" on a delegated child, and as "stop every
    // running task, report nothing" on its parent.
    if (stopMockDelegatedChild(threadId)) return true;
    stopMockDelegationParent(threadId);
    return interruptMockChatTurn(threadId);
  },
  // The composer strip's monitoring Stop. Mirrors the real backend closely
  // enough to be demoable: clear the pane's `monitoring` status + its
  // manual-monitor reason, then re-emit so the row leaves and the
  // sidebar badge clears in one frame.
  agent_chat_stop_monitoring: (a) => {
    // `threadId` is nullable: a pane can be flagged monitoring with no chat
    // thread bound to it, and Stop has to work there too. The caller's pane
    // id wins, exactly like the real command.
    const { threadId, paneId: explicitPaneId } = a as {
      threadId: string | null;
      paneId?: string;
    };
    const paneId =
      explicitPaneId || (threadId ? findChatPaneIdForThread(threadId) : null);
    if (!paneId) return undefined;
    const paneStatuses = { ...appState.pane_statuses };
    const manualMonitors = { ...(appState.manual_monitors ?? {}) };
    if (paneStatuses[paneId] === "monitoring") delete paneStatuses[paneId];
    delete manualMonitors[paneId];
    appState = {
      ...appState,
      pane_statuses: paneStatuses,
      manual_monitors: manualMonitors,
    };
    emitAppState();
    return undefined;
  },
  // Liveness probe used by the remount-hydrate path to tell a live run
  // (whose terminal event simply hasn't persisted yet) apart from a
  // genuinely-interrupted one. The mock tracks in-flight turns in
  // `chatActiveTurns`, so mirror that directly.
  //
  // The real command also ORs in "the parent turn settled but delegated
  // agents are still working" (see `agent_chat_turn_active`). The mock has
  // no subagent tracker, so it models only the first signal — a mock
  // scenario that yields mid-delegation would read as not-live here.
  agent_chat_turn_active: (a) => {
    const { threadId } = a as { threadId: string };
    return chatActiveTurns.has(threadId);
  },
  // `/btw` side chats: a scripted fork that streams a canned answer on the
  // `agent-chat-side-chat` event, so the pane can be exercised in `npm run dev`.
  agent_chat_side_chat_start: (a) => {
    const { sideId, threadId, text } = a as { sideId: string; threadId: string; text: string };
    if (!threadId) throw new Error("This chat hasn't started a session yet.");
    const record = handlers.agent_chat_get_session({ threadId }) as AgentChatSessionRecord | null;
    const provider = record?.provider ?? "claude";
    const model = record?.model ?? null;
    const effort = record?.effort ?? null;
    mockSideChats.set(sideId, { timers: [] });
    savedMockSideChats.set(sideId, { side_id: sideId, parent: threadId, provider, model, effort, turns: [] });
    streamMockSideAnswer(sideId, text, true);
    return { model, effort };
  },
  agent_chat_side_chat_list: (a) => [...savedMockSideChats.values()].reverse()
    .filter((chat) => chat.parent === a.threadId)
    .map(({ parent: _parent, ...chat }) => structuredClone(chat)),
  agent_chat_side_chat_send: (a) => {
    const { sideId, text } = a as { sideId: string; text: string };
    if (!mockSideChats.has(sideId)) throw new Error("This side chat has ended. Start a new one with /btw.");
    streamMockSideAnswer(sideId, text, false);
  },
  agent_chat_side_chat_close: (a) => {
    const { sideId } = a as { sideId: string };
    const chat = mockSideChats.get(sideId);
    if (!chat) return;
    chat.timers.forEach((t) => window.clearTimeout(t));
    mockSideChats.delete(sideId);
    const turns = savedMockSideChats.get(sideId)?.turns;
    const turn = turns?.[turns.length - 1];
    if (turn?.status === "streaming") {
      turn.status = "error";
      turn.error = "The side chat ended before it answered.";
    }
  },
  // Real backend hands the decision to the provider, which resolves the
  // request and echoes `request_resolved` back over the thread channel.
  // Mirror that so the `?askq=1` seed actually settles (panel dismounts,
  // the answer lands as a reply bubble) instead of hanging pending.
  agent_chat_question_attention: () => mockQuestionAttention(),
  agent_chat_answer_question: (a) => {
    const action = a.action as import("@/tauri/commands").QuestionAction;
    if (action.action === "answer") {
      asyncQuestionResolution = {
        status: "answered",
        submission_id: action.submission_id,
        answers: action.answers,
        delivery: { kind: "inflight", turn_id: "sample-turn" },
      };
      setTimeout(() => {
        emitChatEvent(a.threadId as string, {
          type: "item_completed",
          thread_id: a.threadId,
          turn_id: "sample-turn",
          item: {
            kind: "assistant_text",
            text: `The interface is ready. I’ll use ${action.answers[0]} for storage.`,
          },
        });
        emitChatEvent(a.threadId as string, {
          type: "turn_completed",
          thread_id: a.threadId,
          turn_id: "sample-turn",
          status: { kind: "success" },
          usage: null,
        });
      }, 900);
    } else if (action.action === "dismiss")
      asyncQuestionResolution = { status: "dismissed" };
    else if (action.action === "reopen")
      asyncQuestionResolution = { status: "pending" };
    asyncQuestionRevision++;
    emitChatEvent(a.threadId as string, {
      type: "question_resolved",
      thread_id: a.threadId,
      question_id: a.questionId,
      resolution: asyncQuestionResolution,
    });
    emitEvent("agent-chat-question-attention", mockQuestionAttention());
    return asyncQuestionResolution;
  },
  agent_chat_respond_to_request: (a) => {
    const { threadId, requestId, decision } = a as {
      threadId: string;
      requestId: string;
      decision: unknown;
    };
    emitChatEvent(threadId, {
      type: "request_resolved",
      thread_id: threadId,
      request_id: requestId,
      decision,
    });
    return undefined;
  },
  agent_chat_set_model: (a) => { if (a.provider === "acp") customAcpMock.setModel(String(a.threadId), String(a.model)); },
  agent_chat_set_service_tier: () => undefined,
  agent_chat_set_permission_mode: () => undefined,
  agent_chat_stop_session: (a) => customAcpMock.handlers.agent_chat_stop_session(a),
  agent_chat_delete_session: () => undefined,
  agent_chat_list_turn_checkpoints: (a) => {
    if (a.threadId !== MOCK_CHAT_THREAD_ID) return [];
    const checkpoint = mockTailTurnCheckpoint();
    return checkpoint ? [checkpoint] : [];
  },
  agent_chat_revert_turn_checkpoint: (a) => {
    const checkpoint = mockTailTurnCheckpoint();
    if (
      a.threadId !== MOCK_CHAT_THREAD_ID ||
      checkpoint === null ||
      a.turnIndex !== checkpoint.turn_index
    ) {
      throw new Error("This turn checkpoint no longer exists.");
    }
    mockChatRevertCutoff = checkpoint.transcript_cutoff_id;
    mockChatCanRestoreRevertedFiles = a.restoreFiles !== false;
    emitEvent("agent_chat_turn_checkpoint_reverted", {
      thread_id: MOCK_CHAT_THREAD_ID,
      turn_index: checkpoint.turn_index,
      transcript_cutoff_id: checkpoint.transcript_cutoff_id,
      remaining_checkpoints: [],
    });
    return [];
  },
  // The mock has no workspace files; restoring them leaves the rewound
  // transcript as it is, like the real command.
  agent_chat_undo_turn_revert: (a) => {
    if (a.threadId !== MOCK_CHAT_THREAD_ID || !mockChatCanRestoreRevertedFiles) {
      throw new Error("There is no revert to undo for this chat.");
    }
    mockChatCanRestoreRevertedFiles = false;
    return undefined;
  },
  agent_chat_get_turn_diff: (a) =>
    a.threadId === MOCK_CHAT_THREAD_ID
      ? mockTurnDiff(String(a.threadId), String(a.turnId))
      : null,
  grep_count_pattern: () => 0,

  // Clipboard-image paste fallback (agent-chat composer). The real
  // command reads the OS clipboard server-side; in the browser there's
  // no such surface, so reject like the "no image on clipboard" case.
  // The composer's clipboardData fast path handles real image pastes in
  // the browser, and this rejection makes a text-only paste fall
  // through to the default (plain-text) behaviour.
  paste_clipboard_image: () => {
    throw new Error("clipboard read_image failed: no image (dev mock)");
  },

  // ── Agent chat per-thread event channel (issue #75) ──
  // Mirrors AgentChatChannelRegistry: newest attach wins, detach is
  // generation-guarded so a stale unmount can't tear down a newer
  // pane's channel.
  attach_agent_chat_output: (a) => {
    const threadId = a.threadId as string;
    const generation = ++chatChannelGeneration;
    chatChannels.set(threadId, {
      channel: a.channel,
      generation,
      nextIndex: 0,
    });
    seedPendingAskQuestion(threadId);
    seedPendingApproval(threadId);
    seedAsyncQuestion(threadId);
    if (workspaceScenario && !workspaceScenarioStarted && threadId === MOCK_CHAT_THREAD_ID) {
      workspaceScenarioStarted = true;
      window.setTimeout(() => streamWorkspaceLaunch(threadId, { emit: emitChatEvent, openWorkspace: openMockLaunchedWorkspace }), 400);
    }
    if (
      delegationScenario &&
      !delegationScenarioStarted &&
      threadId === MOCK_CHAT_THREAD_ID
    ) {
      delegationScenarioStarted = true;
      // Past the empty hydrate, so the first event lands on a mounted pane.
      window.setTimeout(
        () => streamMockDelegatedTask(delegationScenario, threadId),
        400,
      );
    }
    return generation;
  },
  detach_agent_chat_output: (a) => {
    const threadId = a.threadId as string;
    const entry = chatChannels.get(threadId);
    if (entry && entry.generation === a.generation) {
      chatChannels.delete(threadId);
    }
    return undefined;
  },

  // ── Presets ──
  get_presets: () => presetState,
  // Gemini and Copilot play the agents this machine doesn't have, so the
  // launcher's "not installed" rows show up in dev.
  get_preset_availability: () =>
    Object.fromEntries(
      presetState.presets
        .filter((p) => p.kind === "cli")
        .map((p) => [
          p.id,
          p.id !== "builtin-gemini" && p.id !== "builtin-copilot",
        ]),
    ),
  create_preset: (a) => {
    const id = `custom-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    presetState.presets.push(
      mkPreset({
        id,
        name: (a.name as string) ?? "New preset",
        description: (a.description as string | null) ?? null,
        commands: (a.commands as string[]) ?? [],
        working_directory: (a.workingDirectory as string | null) ?? null,
        launch_mode:
          (a.launchMode as TerminalPreset["launch_mode"]) ?? "new_tab",
        icon: (a.icon as string | null) ?? null,
        pinned: (a.pinned as boolean) ?? true,
        launch_config:
          (a.launchConfig as TerminalPreset["launch_config"]) ?? null,
      }),
    );
    emitPresets();
    return id;
  },
  update_preset: (a) => {
    const p = presetState.presets.find((x) => x.id === a.id);
    if (p) {
      if (a.name != null) p.name = a.name as string;
      if (a.description !== undefined)
        p.description = (a.description as string | null) ?? null;
      if (a.commands != null) p.commands = a.commands as string[];
      if (a.launchMode != null)
        p.launch_mode = a.launchMode as TerminalPreset["launch_mode"];
      if (a.icon !== undefined) p.icon = (a.icon as string | null) ?? null;
      if (a.autoRunOnWorkspace != null)
        p.auto_run_on_workspace = a.autoRunOnWorkspace as boolean;
      if (a.autoRunOnNewTab != null)
        p.auto_run_on_new_tab = a.autoRunOnNewTab as boolean;
      if (a.launchConfig != null)
        p.launch_config = a.launchConfig as TerminalPreset["launch_config"];
      else if (a.clearLaunchConfig === true) p.launch_config = null;
      emitPresets();
    }
    return undefined;
  },
  delete_preset: (a) => {
    presetState.presets = presetState.presets.filter((x) => x.id !== a.id);
    emitPresets();
    return undefined;
  },
  set_preset_pinned: (a) => {
    const p = presetState.presets.find((x) => x.id === a.id);
    if (p) {
      p.pinned = a.pinned as boolean;
      emitPresets();
    }
    return undefined;
  },
  set_preset_bar_visible: (a) => {
    presetState.bar_visible = a.visible as boolean;
    emitPresets();
    return undefined;
  },
  reorder_presets: (a) => {
    const from = presetState.presets.findIndex((x) => x.id === a.presetId);
    const to = a.targetIndex as number;
    if (from >= 0 && to >= 0 && to < presetState.presets.length) {
      const [moved] = presetState.presets.splice(from, 1);
      presetState.presets.splice(to, 0, moved);
      emitPresets();
    }
    return undefined;
  },
  /**
   * Records the launch instead of spawning a PTY. The starting prompt stays
   * in Drafts; the record lets the mock UI show which preset was selected.
   */
  apply_preset: (a) => {
    const record = {
      workspaceId: String(a.workspaceId ?? ""),
      presetId: String(a.presetId ?? ""),
      overrideMode: (a.overrideMode as string) ?? null,
      prompt: (a.initialPrompt as string) ?? null,
    };
    agentHandoffs.push(record);
    console.info(
      `[mock] apply_preset → ${record.presetId} in ${record.workspaceId} (${record.overrideMode})`,
      record.prompt ?? "(no prompt)",
    );
    return null;
  },

  // ── Editors / tooling ──
  detect_editors: () => [
    { id: "cursor", name: "Cursor", command: "cursor" },
    { id: "code", name: "VS Code", command: "code" },
  ],
  open_in_editor: () => undefined,
  // No mock project configures a run command, so answer the way the backend
  // does then (Ctrl+Shift+G shows the failure toast).
  run_project_dev_command: () => {
    throw "No run command configured. Set one in Settings → Workspaces → Projects.";
  },

  // ── GitHub / PRs (pre-seeded; never hit a real API) ──
  // Host-scoped readiness for one checkout. Answers from the seeded
  // workspace's `provider_kind` so a GitLab workspace exercises the
  // GitLab copy path rather than falling through to GitHub's.
  check_provider_auth: (a) => {
    const path = a.path as string;
    if (mockLacksRemote(path)) {
      return {
        kind: "unknown",
        supported: false,
        installed: false,
        authenticated: false,
        username: null,
        operations: NO_MOCK_OPERATIONS,
        has_remote: false,
      };
    }
    const workspace = appState.workspaces.find(
      (w) => w.cwd === path || w.project_root === path,
    );
    const kind = workspace?.provider_kind ?? "github";
    const supported = kind === "github" || kind === "gitlab";
    const signedOut = supported && mockSignedOut;
    return {
      kind,
      supported,
      installed: true,
      authenticated: !signedOut,
      has_remote: true,
      username: signedOut ? null : kind === "gitlab" ? "mock-glab" : "mock-dev",
      // Standing in for the adapters' own declarations — see
      // `git_provider/provider.rs`. GitLab is missing exactly one
      // operation, and Bitbucket declares nothing at all, so both the
      // partial and the empty case are reachable in the running app.
      operations: withThreadOps(MOCK_PROVIDER_OPERATIONS[kind] ?? NO_MOCK_OPERATIONS),
    };
  },
  // Settings → Source Control. Deliberately mixed so both diagnostic
  // states are visible at once: GitHub ready, GitLab installed-but-
  // missing (the case whose fix-it line points at an install URL), and
  // the two products with no adapter rendering as dimmed rows.
  discover_source_control: () => [
    {
      kind: "github",
      supported: true,
      cli_installed: true,
      cli_version: "gh version 2.63.2 (2026-01-14)",
      authenticated: true,
      account: "mock-dev",
      detail: null,
      capabilities: {
        has_pull_requests: true,
        has_checks: true,
        has_issues: true,
        has_inline_comments: true,
        has_review_threads: true,
        has_deployments: true,
        has_reviews: true,
        has_fork_pr_fetch: true,
      },
    },
    {
      kind: "gitlab",
      supported: true,
      cli_installed: false,
      cli_version: null,
      authenticated: false,
      account: null,
      detail: "`glab` was not found on PATH, so Codemux cannot talk to GitLab.",
      capabilities: {
        has_pull_requests: true,
        has_checks: true,
        has_issues: true,
        has_inline_comments: true,
        has_review_threads: true,
        has_deployments: false,
        has_reviews: true,
        has_fork_pr_fetch: true,
      },
    },
    {
      kind: "bitbucket",
      supported: false,
      cli_installed: false,
      cli_version: null,
      authenticated: false,
      account: null,
      detail: "Codemux has no Bitbucket integration yet.",
      capabilities: {
        has_pull_requests: false,
        has_checks: false,
        has_issues: false,
        has_inline_comments: false,
        has_review_threads: false,
        has_deployments: false,
        has_reviews: false,
        has_fork_pr_fetch: false,
      },
    },
    {
      kind: "azure_devops",
      supported: false,
      cli_installed: false,
      cli_version: null,
      authenticated: false,
      account: null,
      detail: "Codemux has no Azure DevOps integration yet.",
      capabilities: {
        has_pull_requests: false,
        has_checks: false,
        has_issues: false,
        has_inline_comments: false,
        has_review_threads: false,
        has_deployments: false,
        has_reviews: false,
        has_fork_pr_fetch: false,
      },
    },
  ],
  refresh_workspace_pr: (a) => findWorkspace(a.workspaceId)?.pr_number ?? null,
  // Issue detail popover (sidebar row + Agent Chat Context Row): expand
  // the workspace's seeded `linked_issue` into a full GitHubIssue so
  // the popover renders real content instead of an empty shell.
  get_github_issue: (a) => {
    const linked = findWorkspace(a.workspaceId)?.linked_issue;
    if (!linked || linked.number !== (a.issueNumber as number)) return null;
    return mockGithubIssue(linked);
  },
  list_github_issues: (a) => {
    const workspace = findWorkspace(a.workspaceId);
    return workspace ? mockGithubIssuesByPath(workspace.cwd, a.search) : [];
  },
  list_github_issues_by_path: (a) => mockGithubIssuesByPath(String(a.path ?? ""), a.search),
  get_github_issue_by_path: (a) => {
    const issue = mockGithubIssuesByPath(String(a.path ?? ""), undefined)
      .find((candidate) => candidate.number === Number(a.issueNumber));
    if (!issue) throw new Error("Issue not found in this mock repository");
    return issue;
  },
  list_incoming_prs: () => [],

  // ── Pull Requests page ──
  //
  // Two roots always reject, for the two different reasons the footer
  // has to be able to say: one is unreachable, and one is on a host with
  // no adapter — so the footer line (and the promise that the other
  // repositories keep their rows) is reachable without unplugging
  // anything.
  list_prs_overview: async (a) => {
    const path = String(a.path ?? "");
    // Answered before any refusal, like the real command: no remote means
    // nothing to ask, not a failure.
    if (mockLacksRemote(path)) return { viewer: null, items: [], local_only: true };
    if (path === MOCK_UNREACHABLE_ROOT) {
      return Promise.reject(
        "could not resolve host: git.scratchpad.example.com",
      );
    }
    const refused = undeclaredRefusal(path, "list_read", "list or read pull requests");
    if (refused) return Promise.reject(refused);
    // Before the delay: a refusal for spending comes straight back, and
    // it is the fact that it comes back *fast* that makes a retrying
    // client so expensive.
    if (prBudgetSpent) return Promise.reject(RATE_LIMIT_REFUSAL);
    await new Promise((resolve) => setTimeout(resolve, PR_LIST_DELAY_MS));
    if (prOverviewOutage) {
      return Promise.reject("could not resolve host: api.github.com");
    }
    const seed = MOCK_PR_OVERVIEW[path];
    if (!seed) return { viewer: null, items: [] };
    return {
      viewer: seed.viewer,
      // No host answers the rollup on the list call: `null` here means
      // "not measured", and the stats half is what measures it.
      items: seed.numbers.map((n) => overviewItem(n)).filter(Boolean),
    };
  },

  /**
   * What is left of the budget, and when it refills.
   *
   * Asked only after a refusal, and never metered by the host — so the
   * mock answers instantly and without a delay knob. The reset it
   * reports is what the strip counts down to.
   */
  github_rate_limit: async () => ({
    graphql_remaining: prBudgetSpent ? 0 : 4_140,
    graphql_reset: Math.floor(Date.now() / 1000) + 15 * 60,
    core_remaining: 5_000,
    core_reset: Math.floor(Date.now() / 1000) + 42 * 60,
  }),

  refresh_github_read_cache: () => undefined,

  /**
   * The slow half, deliberately slow.
   *
   * 800ms is not a guess at gh's latency — it is long enough that the
   * two-phase paint is something you can watch happen in dev rather than
   * something you have to trust the code about. If the dots ever stop
   * arriving after the rows, this handler is where you'll see it.
   */
  list_prs_overview_stats: async (a) => {
    const path = String(a.path ?? "");
    if (prBudgetSpent) return Promise.reject(RATE_LIMIT_REFUSAL);
    if (path === MOCK_UNREACHABLE_ROOT || prOverviewOutage) {
      return Promise.reject("could not resolve host: api.github.com");
    }
    // Gated on `checks_status` in the backend, not `list_read`.
    const refused = undeclaredRefusal(path, "checks_status", "read check or pipeline status");
    if (refused) return Promise.reject(refused);
    await new Promise((resolve) => setTimeout(resolve, PR_STATS_DELAY_MS));
    if (prStatsOutage) {
      return Promise.reject("gh: could not compute status checks");
    }
    const seed = MOCK_PR_OVERVIEW[path];
    if (!seed) return [];
    return seed.numbers.map(overviewStats).filter(Boolean);
  },

  // Closed and merged rows, for the list's state dropdown.
  list_pull_requests: (a) => {
    const path = String(a.path ?? "");
    const refused = undeclaredRefusal(path, "list_read", "list or read pull requests");
    if (refused) return Promise.reject(refused);
    const state = String(a.state ?? "open");
    const open = MOCK_PR_OVERVIEW[path]?.numbers ?? [];
    const history = MOCK_PR_HISTORY[path] ?? [];
    const numbers =
      state === "closed" ? history : state === "all" ? [...open, ...history] : open;
    return numbers.map((n) => mutablePrs[n]).filter(Boolean);
  },

  // The page opens a PR by number, not by whatever branch a checkout
  // happens to be standing on.
  get_github_pr_by_path: (a) => mutablePrs[Number(a.prNumber)] ?? null,
  // Host events only. An agent run reaches the rail by being recorded
  // locally during a real handoff, never from here.
  get_pr_timeline: (a) => MOCK_PR_TIMELINES[Number(a.prNumber)] ?? [],

  // ── Review panel ──
  //
  // Without `check_github_repo` the panel's gate resolves `repoSupported`
  // to null, every PR query stays disabled and the pane sits on a
  // skeleton forever — so this is load-bearing, not decoration.
  check_github_repo: () => true,

  get_branch_pull_request: (a) => prForPath(a.path) ?? null,

  // ── Opening a pull request (5a) ──

  /** The commits the form drafts a title and a description from. */
  git_commits_ahead: (a) => MOCK_COMMITS_AHEAD[String(a.path ?? "")] ?? [],
  // A beat of latency so the form's "writing" state is visible.
  generate_ai_pr_description: async (a) => {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const commits = MOCK_COMMITS_AHEAD[String(a.path ?? "")] ?? [];
    return {
      title: "feat(chat): stream replies through one channel",
      body: [
        "Replies arrived only once the whole turn had finished, so long answers sat blank for seconds.",
        "",
        "This streams each reply through a single channel as it is produced.",
        "",
        ...commits.map((c) => `- ${c.subject}`),
      ].join("\n"),
    };
  },

  /**
   * Create, for real as far as the rest of the mock is concerned.
   *
   * The new pull request is registered under the checkout's path and
   * written onto the workspace snapshot, so everything downstream — the
   * panel flipping to the review view, the sidebar's PR pill, the
   * overview row — behaves the way it would after a real create rather
   * than needing its own special case.
   */
  create_pull_request: (a) => {
    const path = String(a.path ?? "");
    const workspace = appState.workspaces.find(
      (w) => (w.worktree_path ?? w.cwd) === path,
    );
    const number = nextMockPrNumber++;
    const pr: PullRequestInfo = {
      ...structuredClone(MOCK_PULL_REQUESTS[142]),
      number,
      title: String(a.title ?? ""),
      body: String(a.body ?? "") || null,
      base_branch: String(a.base ?? "main"),
      head_branch: workspace?.git_branch ?? null,
      is_draft: Boolean(a.draft),
      state: "OPEN",
      url: `https://github.com/example/codemux/pull/${number}`,
      // A pull request you just opened is yours, has no verdict on it
      // and nobody has been asked to look at it yet — none of which is
      // true of the fixture whose shape is being borrowed.
      author: MOCK_PR_VIEWER,
      review_decision: null,
      review_requests: [],
      latest_reviews: [],
      mergeable: "MERGEABLE",
      merge_state_status: "CLEAN",
      merged_by: null,
      merged_at: null,
      checks_passing: null,
      comments: [],
      totalComments: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    mutablePrs[number] = pr;
    createdPrPaths[path] = number;
    if (workspace) {
      workspace.pr_number = number;
      workspace.pr_state = a.draft ? "draft" : "open";
      workspace.pr_url = pr.url;
      workspace.pr_head_branch = workspace.git_branch;
      emitAppState();
    }
    return pr;
  },

  // Which of the two no-PR empty states applies turns on whether the
  // branch is on the remote at all, so one seeded checkout is
  // deliberately local-only and everything else is pushed.
  get_git_branch_info: (a) => {
    const path = String(a.path ?? "");
    const ws = appState.workspaces.find((w) => (w.worktree_path ?? w.cwd) === path);
    return {
      branch: ws?.git_branch ?? null,
      ahead: ws?.git_ahead ?? 0,
      behind: ws?.git_behind ?? 0,
      has_upstream: path !== MOCK_LOCAL_ONLY_PATH,
    };
  },

  get_pull_request_checks: (a) => {
    const number = a.prNumber != null ? Number(a.prNumber) : prForPath(a.path)?.number;
    if (number == null) return [];
    return checksDetailOverrides[number] ?? MOCK_PR_CHECKS[number] ?? [];
  },

  get_pr_review_comments: (a) => {
    const number = a.prNumber != null ? Number(a.prNumber) : prForPath(a.path)?.number;
    if (number == null) return [];
    return mutablePrReviews[number] ?? MOCK_PR_REVIEWS[number] ?? [];
  },

  get_pr_inline_comments: (a) => {
    const num = Number(a.prNumber);
    return inlineCommentsFor(num);
  },

  get_pr_review_threads: (a) => threadsFor(Number(a.prNumber)),

  /**
   * A reply, with a delay you can see.
   *
   * ~400ms on purpose: the promise is what clears the composer, so the
   * gap between pressing ⌘↵ and the text disappearing is the whole
   * behaviour being demonstrated — the words are still there while the
   * request is in flight, and a failure leaves them there for good.
   */
  reply_to_pr_thread: (a) => {
    const num = Number(a.prNumber);
    const threadId = String(a.threadId ?? "");
    const body = String(a.body ?? "");
    return new Promise((resolve, reject) => {
      setTimeout(() => {
        if (mockThreadReplyFails) {
          reject("host unreachable: dial tcp: lookup api.github.com: no such host");
          return;
        }
        const thread = threadsFor(num).find((t) => t.id === threadId);
        if (!thread) {
          reject(`No thread ${threadId} on #${num}`);
          return;
        }
        const id = Date.now();
        thread.comments.push({
          id: `PRRC_${id}`,
          database_id: id,
          author: "mock-dev",
          body,
          created_at: new Date().toISOString(),
        });
        resolve(undefined);
      }, mockThreadReplyDelayMs);
    });
  },

  set_pr_thread_resolved: (a) => {
    const num = Number(a.prNumber);
    const threadId = String(a.threadId ?? "");
    const thread = threadsFor(num).find((t) => t.id === threadId);
    if (!thread) return Promise.reject(`No thread ${threadId} on #${num}`);
    if (!thread.is_resolvable) {
      return Promise.reject("This discussion cannot be resolved.");
    }
    thread.is_resolved = Boolean(a.resolved);
    return undefined;
  },

  get_github_pr_diff_by_path: (a) => prDiffFor(Number(a.prNumber), Boolean(a.full)),

  get_pr_review_diff: (a) => prDiffFor(Number(a.prNumber), true),

  add_pr_inline_comment: (a) => {
    const num = Number(a.prNumber);
    if (num === MOCK_SUBMIT_FAILURE_PR) {
      return Promise.reject(
        "host unreachable: dial tcp: lookup api.github.com: no such host",
      );
    }
    const comment = (a.comment ?? {}) as {
      file?: string;
      body?: string;
      line?: number;
    };
    inlineCommentsFor(num).push({
      id: Date.now(),
      author: "mock-dev",
      body: String(comment.body ?? ""),
      path: String(comment.file ?? ""),
      line: comment.line ?? null,
      created_at: new Date().toISOString(),
      in_reply_to_id: null,
      pull_request_review_id: null,
    });
    return undefined;
  },

  /**
   * The whole pending review in one call.
   *
   * All-or-nothing on purpose, matching the host: the rejection happens
   * before anything is written, so a failed submit leaves neither a
   * review nor a stray comment behind — which is what makes "your notes
   * are still here" true rather than hopeful.
   */
  submit_pr_review_with_comments: (a) => {
    const num = Number(a.prNumber);
    if (num === MOCK_SUBMIT_FAILURE_PR) {
      return Promise.reject(
        "host unreachable: dial tcp: lookup api.github.com: no such host",
      );
    }
    const event = String(a.event ?? "comment");
    const reviewId = Date.now();
    const reviews = (mutablePrReviews[num] ??= [...(MOCK_PR_REVIEWS[num] ?? [])]);
    reviews.push({
      id: reviewId,
      author: "mock-dev",
      body: String(a.body ?? ""),
      state:
        event === "approve"
          ? "APPROVED"
          : event === "request-changes"
            ? "CHANGES_REQUESTED"
            : "COMMENTED",
      created_at: new Date().toISOString(),
    });

    const comments = Array.isArray(a.comments) ? a.comments : [];
    const inline = inlineCommentsFor(num);
    comments.forEach((raw, i) => {
      const c = raw as { file?: string; body?: string; line?: number };
      inline.push({
        id: reviewId + i + 1,
        author: "mock-dev",
        body: String(c.body ?? ""),
        path: String(c.file ?? ""),
        line: c.line ?? null,
        created_at: new Date().toISOString(),
        in_reply_to_id: null,
        // Grouped under the review that carried them, so they surface
        // as one thread on Summary rather than N loose remarks.
        pull_request_review_id: reviewId,
      });
    });

    const pr = mutablePr(num);
    if (pr && event === "approve") pr.review_decision = "APPROVED";
    if (pr && event === "request-changes") pr.review_decision = "CHANGES_REQUESTED";
    emitAppState();
    return undefined;
  },

  get_check_log_excerpt: (a) => {
    const checks = MOCK_PR_CHECKS[Number(a.prNumber)] ?? [];
    const check = checks.find((c) => c.name === a.checkName);
    // Only failing checks carry an excerpt, mirroring
    // `gh run view --log-failed`.
    return check?.conclusion === "fail" ? MOCK_CHECK_LOG_EXCERPT : "";
  },

  submit_pr_review: (a) => {
    const num = Number(a.prNumber);
    if (num === MOCK_SUBMIT_FAILURE_PR) {
      // The one PR that always refuses, so the submit-failed drift
      // notice (and the "your text survived" promise behind it) can be
      // re-triggered on demand instead of once per session.
      return Promise.reject(
        "host unreachable: dial tcp: lookup api.github.com: no such host",
      );
    }
    const reviews = (mutablePrReviews[num] ??= [
      ...(MOCK_PR_REVIEWS[num] ?? []),
    ]);
    const event = String(a.event ?? "comment");
    reviews.push({
      id: Date.now(),
      author: "mock-dev",
      body: String(a.body ?? ""),
      state:
        event === "approve"
          ? "APPROVED"
          : event === "request-changes"
            ? "CHANGES_REQUESTED"
            : "COMMENTED",
      created_at: new Date().toISOString(),
    });
    const pr = mutablePr(num);
    if (pr && event === "approve") pr.review_decision = "APPROVED";
    if (pr && event === "request-changes") pr.review_decision = "CHANGES_REQUESTED";
    emitAppState();
    return undefined;
  },

  merge_pull_request: (a) => {
    const num = Number(a.prNumber);
    const pr = mutablePr(num);
    if (!pr) return Promise.reject(`No merge target for #${num}`);
    pr.state = "MERGED";
    pr.is_draft = false;
    pr.merged_by = "mock-dev";
    pr.merged_at = new Date().toISOString();
    syncWorkspacePrState(num, "merged");
    return undefined;
  },

  close_pull_request: (a) => {
    const pr = mutablePr(Number(a.prNumber));
    if (!pr) return Promise.reject(`No pull request #${a.prNumber}`);
    pr.state = "CLOSED";
    syncWorkspacePrState(pr.number, "closed");
    return undefined;
  },

  reopen_pull_request: (a) => {
    const pr = mutablePr(Number(a.prNumber));
    if (!pr) return Promise.reject(`No pull request #${a.prNumber}`);
    pr.state = "OPEN";
    syncWorkspacePrState(pr.number, "open");
    return undefined;
  },

  set_pr_ready: (a) => {
    const pr = mutablePr(Number(a.prNumber));
    if (!pr) return Promise.reject(`No pull request #${a.prNumber}`);
    pr.is_draft = !a.ready;
    syncWorkspacePrState(pr.number, a.ready ? "open" : "draft");
    return undefined;
  },

  update_pull_request: (a) => {
    const pr = mutablePr(Number(a.prNumber));
    if (!pr) return Promise.reject(`No pull request #${a.prNumber}`);
    if (typeof a.title === "string") pr.title = a.title;
    if (typeof a.body === "string") pr.body = a.body;
    pr.updated_at = new Date().toISOString();
    return undefined;
  },

  request_pr_review: (a) => {
    const pr = mutablePr(Number(a.prNumber));
    if (!pr) return Promise.reject(`No pull request #${a.prNumber}`);
    const reviewer = String(a.reviewer ?? "").trim();
    if (!reviewer) return Promise.reject("A reviewer name is required.");
    if (!pr.review_requests.includes(reviewer)) pr.review_requests.push(reviewer);
    return undefined;
  },

  // ── Devices (SSH hosts) ──
  //
  // Backed by the mutable `mockHosts` state above. Nothing here touches a
  // real SSH target; install and test take a moment so the Add device
  // step list is visible in the browser.
  hosts_list: () => mockHosts.map((host) => ({ ...host })),
  hosts_status_list: () => mockHostStatusRows(),
  get_local_device_name: () => "ai-node",
  hosts_ssh_config_hosts: () => ["homelab", "deus@zeus", "pi@raspberrypi.local"],
  // Every requested id qualifies; the last one has no measurable size so
  // the chip's "~X GB" fragment sums only the known ones.
  workspaces_worktree_sizes: (a) => {
    const ids = Array.isArray(a.workspaceIds) ? (a.workspaceIds as string[]) : [];
    return Object.fromEntries(
      ids.map((id, i) => [id, i === ids.length - 1 ? null : 120_000_000 + i * 37_000_000]),
    );
  },
  // A new device answers SSH but has no helper yet, so Add device walks
  // through the install step.
  hosts_add: (a) => {
    const now = new Date().toISOString();
    const host: HostView = {
      id: Math.max(0, ...mockHosts.map((h) => h.id)) + 1,
      server_id: null,
      name: String(a.name ?? "new-device").trim(),
      ssh_target: String(a.sshTarget ?? "user@host").trim(),
      created_at: now,
      updated_at: now,
      dirty: true,
    };
    mockHosts.push(host);
    mockHostStatus.set(host.id, {
      host_id: host.id,
      probed: true,
      reachable: true,
      last_seen_at: now,
      last_error: "codemux-remote is not installed on this host",
      disk_bytes: null,
      remote_control_serving: false,
    });
    return { ...host };
  },
  hosts_update: (a) => {
    const host = findMockHost(a.id);
    host.name = String(a.name ?? host.name).trim();
    host.ssh_target = String(a.sshTarget ?? host.ssh_target).trim();
    host.updated_at = new Date().toISOString();
    host.dirty = true;
    return { ...host };
  },
  hosts_delete: (a) => {
    const id = findMockHost(a.id).id;
    mockHosts.splice(mockHosts.findIndex((h) => h.id === id), 1);
    mockHostStatus.delete(id);
    mockInstalledHosts.delete(id);
    return undefined;
  },
  hosts_test_connection: async (a) => {
    const host = findMockHost(a.id);
    await new Promise((r) => setTimeout(r, 400));
    if (mockHostStatus.get(host.id)?.reachable === false) {
      return {
        ok: false,
        message: `ssh: connect to host ${host.ssh_target.split("@").pop()} port 22: Connection timed out`,
        needs_install: false,
        uname: null,
      };
    }
    if (!mockInstalledHosts.has(host.id)) {
      return {
        ok: false,
        message: "Reachable, but codemux-remote isn't installed yet (Linux x86_64)",
        needs_install: true,
        uname: "Linux x86_64",
      };
    }
    return {
      ok: true,
      message: `Connected. codemux-remote v${MOCK_REMOTE_VERSION} is installed (Linux x86_64)`,
      needs_install: false,
      uname: null,
    };
  },
  hosts_bootstrap_install: async (a) => {
    const host = findMockHost(a.id);
    await new Promise((r) => setTimeout(r, 1200));
    markMockHostInstalled(host.id);
    return {
      ok: true,
      message: `codemux-remote v${MOCK_REMOTE_VERSION} installed on ${host.name}`,
    };
  },
  hosts_reinstall_remote: async (a) => {
    const host = findMockHost(a.id);
    await new Promise((r) => setTimeout(r, 1200));
    markMockHostInstalled(host.id);
    return {
      ok: true,
      message:
        `codemux-remote v${MOCK_REMOTE_VERSION} reinstalled on ${host.name}. ` +
        "Active terminal daemons keep running and use the new binary when they restart. " +
        "Stopped headless services are started; running ones use the new binary after restart.",
    };
  },

  // ── Web Remote Access ──
  //
  // Server state machine defined above. Reads reflect current state;
  // mutators patch it and re-emit `web-remote-state-changed`, so the panel
  // (and any second desktop UI) live-updates just like the real backend.
  web_remote_status: () => buildWebRemoteStatus(),
  web_remote_e2e_local_mode: () => false,
  web_remote_enable: () => {
    webRemoteEnabled = true;
    // Like the backend: a failed LAN bind with relay mode off rolls the
    // switch back (nothing would be running); with relay on it stands.
    if (webRemoteLanEnabled && webRemoteBindError && !webRemoteRelayEnabled) {
      webRemoteEnabled = false;
      emitWebRemoteState();
      throw new Error(webRemoteBindError);
    }
    reconcileMockRelay();
    emitWebRemoteState();
    return buildWebRemoteStatus();
  },
  web_remote_disable: () => {
    webRemoteEnabled = false;
    reconcileMockRelay();
    emitWebRemoteState();
    return buildWebRemoteStatus();
  },
  web_remote_set_config: (a) => {
    if (typeof a.port === "number") webRemotePort = a.port;
    if (typeof a.requireApproval === "boolean") {
      webRemoteRequireApproval = a.requireApproval;
    }
    if (
      a.bindScope === "all" ||
      a.bindScope === "tailscale" ||
      a.bindScope === "loopback"
    ) {
      webRemoteBindScope = a.bindScope;
    }
    if (typeof a.accountModeEnabled === "boolean") {
      webRemoteAccountMode = a.accountModeEnabled;
    }
    if (typeof a.trustAccountBrowsers === "boolean") {
      webRemoteTrustAccount = a.trustAccountBrowsers;
    }
    if (typeof a.relayModeEnabled === "boolean") {
      webRemoteRelayEnabled = a.relayModeEnabled;
    }
    if (typeof a.lanEnabled === "boolean") {
      webRemoteLanEnabled = a.lanEnabled;
    }
    // A port change is how a user clears a "port taken" bind failure.
    if (typeof a.port === "number") webRemoteBindError = null;
    reconcileMockRelay();
    emitWebRemoteState();
    return buildWebRemoteStatus();
  },
  web_remote_retry: () => {
    if (!webRemoteEnabled) throw new Error("Remote access is off");
    reconcileMockRelay();
    emitWebRemoteState();
    if (webRemoteLanEnabled && webRemoteBindError != null) {
      throw new Error(webRemoteBindError);
    }
    return buildWebRemoteStatus();
  },
  web_remote_registration_status: () => buildWebRemoteRegistration(),
  web_remote_iroh_node_id: () =>
    webRemoteRelayEnabled && !webRemoteRelayDown ? MOCK_RELAY_NODE_ID : null,
  web_remote_create_pairing: () => mockWebRemotePairing(),
  web_remote_list_endpoints: () =>
    mockWebRemoteEndpoints(webRemotePort).filter((endpoint) => {
      if (webRemoteBindScope === "all") return true;
      if (webRemoteBindScope === "tailscale") {
        return ["loopback", "tailnet", "magicdns"].includes(endpoint.kind);
      }
      return endpoint.kind === "loopback";
    }),
  web_remote_list_sessions: () => webRemoteSessions,
  web_remote_revoke_session: (a) => blockMockRemoteBrowser(String(a.sessionId)),
  web_remote_list_blocked_relay_browsers: () => webRemoteBlockedRelayBrowsers,
  web_remote_restore_relay_browser: (a) => {
    const browser = webRemoteBlockedRelayBrowsers.find((browser) => browser.id === a.sessionId);
    if (!browser) throw new Error("Blocked relay browser is no longer available.");
    webRemoteBlockedRelayBrowsers = webRemoteBlockedRelayBrowsers.filter((entry) => entry !== browser);
    webRemoteSessions = [...webRemoteSessions, {
      ...browser,
      user_agent: null,
      created_at: new Date().toISOString(),
      last_seen_at: null,
      approved: false,
      connected: false,
      source: "account",
    }];
    emitWebRemoteState();
    return buildWebRemoteStatus();
  },
  web_remote_approve_session: (a) => {
    webRemoteSessions = webRemoteSessions.map((s) =>
      s.id === a.sessionId ? { ...s, approved: true, connected: true } : s,
    );
    emitWebRemoteState();
    return buildWebRemoteStatus();
  },
  web_remote_reject_session: (a) => blockMockRemoteBrowser(String(a.sessionId)),

  // ── Cross-device workspace sync registry ──
  //
  // Sibling-device rows (workspace_id: null) for both hosts so the Devices
  // page renders a populated online card (zeus: passpage + partpilot) and
  // a collapsed offline one (pandora). The trailing local row shares a
  // branch with a zeus worktree at a different HEAD so "diverged" shows.
  workspaces_sync_list: () => [
    {
      id: 9101,
      server_id: "ws-zeus-passpage",
      workspace_id: null,
      title: "passpage",
      host_server_id: "srv-zeus",
      project_path: "/home/deus/projects/passpage",
      project_remote: "github.com/deus/passpage",
      git_branch: "main",
      git_head_sha: "c0ffee01",
      project_uid: "uid-passpage",
      workspace_kind: "main",
      default_branch: "main",
      origin_path: "/home/deus/projects/passpage",
      created_at: "2026-08-01T00:00:00Z",
      updated_at: "2026-08-27T00:00:00Z",
      dirty: false,
    },
    {
      id: 9102,
      server_id: "ws-zeus-passpage-ui-polish",
      workspace_id: null,
      title: "passpage-ui-polish",
      host_server_id: "srv-zeus",
      project_path: "/home/deus/projects/passpage",
      project_remote: "github.com/deus/passpage",
      git_branch: "ui-polish-v1",
      git_head_sha: "c0ffee02",
      project_uid: "uid-passpage",
      workspace_kind: "worktree",
      default_branch: "main",
      origin_path: "/home/deus/.codemux/worktrees/passpage/ui-polish-v1",
      created_at: "2026-08-10T00:00:00Z",
      updated_at: "2026-08-27T00:00:00Z",
      dirty: false,
    },
    {
      id: 9103,
      server_id: "ws-zeus-bypass-share-limit",
      workspace_id: null,
      title: "bypass-share-limit-owner",
      host_server_id: "srv-zeus",
      project_path: "/home/deus/projects/passpage",
      project_remote: "github.com/deus/passpage",
      git_branch: "bypass-share-limit-owner",
      git_head_sha: "aaa111",
      project_uid: "uid-passpage",
      workspace_kind: "worktree",
      default_branch: "main",
      origin_path: "/home/deus/.codemux/worktrees/passpage/bypass-share-limit-owner",
      created_at: "2026-08-12T00:00:00Z",
      updated_at: "2026-08-27T00:00:00Z",
      dirty: false,
    },
    {
      id: 9104,
      server_id: "ws-zeus-partpilot",
      workspace_id: null,
      title: "partpilot",
      host_server_id: "srv-zeus",
      project_path: "/home/deus/projects/partpilot",
      project_remote: "github.com/deus/partpilot",
      git_branch: "main",
      git_head_sha: "d00d01",
      project_uid: "uid-partpilot",
      workspace_kind: "main",
      default_branch: "main",
      origin_path: "/home/deus/projects/partpilot",
      created_at: "2026-08-02T00:00:00Z",
      updated_at: "2026-08-27T00:00:00Z",
      dirty: false,
    },
    {
      id: 9105,
      server_id: "ws-zeus-partpilot-bom-import",
      workspace_id: null,
      title: "bom-import",
      host_server_id: "srv-zeus",
      project_path: "/home/deus/projects/partpilot",
      project_remote: "github.com/deus/partpilot",
      git_branch: "feat/bom-import",
      git_head_sha: "d00d02",
      project_uid: "uid-partpilot",
      workspace_kind: "worktree",
      default_branch: "main",
      origin_path: "/home/deus/.codemux/worktrees/partpilot/feat-bom-import",
      created_at: "2026-08-14T00:00:00Z",
      updated_at: "2026-08-27T00:00:00Z",
      dirty: false,
    },
    {
      id: 9106,
      server_id: "ws-zeus-partpilot-supplier-sync",
      workspace_id: null,
      title: "supplier-sync",
      host_server_id: "srv-zeus",
      project_path: "/home/deus/projects/partpilot",
      project_remote: "github.com/deus/partpilot",
      git_branch: "feat/supplier-sync",
      git_head_sha: "d00d03",
      project_uid: "uid-partpilot",
      workspace_kind: "worktree",
      default_branch: "main",
      origin_path: "/home/deus/.codemux/worktrees/partpilot/feat-supplier-sync",
      created_at: "2026-08-20T00:00:00Z",
      updated_at: "2026-08-27T00:00:00Z",
      dirty: false,
    },
    {
      id: 9107,
      server_id: "ws-local-bypass-share-limit",
      workspace_id: "ws-codemux-auth",
      title: "bypass-share-limit-owner",
      host_server_id: null,
      project_path: "/home/deus/projects/passpage",
      project_remote: "github.com/deus/passpage",
      git_branch: "bypass-share-limit-owner",
      git_head_sha: "bbb222",
      project_uid: "uid-passpage",
      workspace_kind: "worktree",
      default_branch: "main",
      origin_path: null,
      created_at: "2026-08-12T00:00:00Z",
      updated_at: "2026-08-27T00:00:00Z",
      dirty: false,
    },
    {
      id: 9001,
      server_id: "ws-partpilot",
      workspace_id: null,
      title: "partpilot",
      host_server_id: "srv-pandora",
      project_path: "/home/deus/projects/partpilot",
      project_remote: "github.com/deus/partpilot",
      git_branch: "main",
      git_head_sha: null,
      project_uid: "uid-partpilot",
      workspace_kind: "main",
      default_branch: "main",
      origin_path: "/home/deus/projects/partpilot",
      created_at: "2026-06-20T00:00:00Z",
      updated_at: "2026-06-26T00:00:00Z",
      dirty: false,
    },
    {
      id: 9002,
      server_id: "ws-activity-labels",
      workspace_id: null,
      title: "activity-labels",
      host_server_id: "srv-pandora",
      project_path: "/home/deus/projects/partpilot",
      project_remote: "github.com/deus/partpilot",
      git_branch: "chat-ux-activity-labels",
      git_head_sha: null,
      project_uid: "uid-partpilot",
      workspace_kind: "worktree",
      default_branch: "main",
      origin_path: "/home/deus/projects/partpilot-activity-labels",
      created_at: "2026-06-21T00:00:00Z",
      updated_at: "2026-06-26T00:00:00Z",
      dirty: false,
    },
    {
      id: 9003,
      server_id: "ws-passpage",
      workspace_id: null,
      title: "passpage",
      host_server_id: "srv-pandora",
      project_path: "/home/deus/projects/passpage",
      project_remote: "github.com/deus/passpage",
      git_branch: "main",
      git_head_sha: null,
      project_uid: "uid-passpage",
      workspace_kind: "main",
      default_branch: "main",
      origin_path: "/home/deus/projects/passpage",
      created_at: "2026-06-22T00:00:00Z",
      updated_at: "2026-06-26T00:00:00Z",
      dirty: false,
    },
  ],
  workspaces_sync_now: () => undefined,

  // ── MCP runtime ──
  //
  // Sample fleet sized so the Settings section exercises its states:
  // the always-on Codemux row plus user servers from several provider
  // scopes, one errored. Tool counts intentionally sum past the
  // "many tools" advisory threshold so the informational note renders.
  get_mcp_runtime_status: () => MOCK_MCP_RUNTIMES,
  list_mcp_servers: () => MOCK_MCP_SERVERS,
  prime_mcp_runtime: () => MOCK_MCP_RUNTIMES,
  set_mcp_disabled_ids: () => undefined,
  start_mcp_server_cmd: (args: Args) =>
    MOCK_MCP_RUNTIMES.find((r) => r.id === args.id) ?? MOCK_MCP_RUNTIMES[0],
  stop_mcp_server_cmd: (args: Args) => ({
    ...(MOCK_MCP_RUNTIMES.find((r) => r.id === args.id) ?? MOCK_MCP_RUNTIMES[0]),
    status: { kind: "stopped" },
  }),
  restart_mcp_server_cmd: (args: Args) =>
    MOCK_MCP_RUNTIMES.find((r) => r.id === args.id) ?? MOCK_MCP_RUNTIMES[0],
  approve_mcp_server: (args: Args) => {
    const index = MOCK_MCP_RUNTIMES.findIndex((r) => r.id === args.id);
    if (index < 0) throw new Error(`no such server: ${String(args.id)}`);
    const row: McpServerRuntime = {
      ...MOCK_MCP_RUNTIMES[index],
      status: { kind: "running", toolCount: 3 },
      toolsCount: 3,
    };
    MOCK_MCP_RUNTIMES[index] = row;
    emitEvent("mcp-status-changed", row);
    return row;
  },
  list_mcp_tools_for_server: (args: Args) =>
    mockMcpToolsForServer(String(args.id)),

  // ── Branch listing (Thread Scope row's "from ⑂ branch" picker) ──
  //
  // Mirrors `git_list_branches_detailed`: deduped local/remote
  // branches sorted by recency. Names overlap the seeded codemux
  // worktree workspaces (mock-fixtures.ts) so the picker's
  // All/Worktrees tabs and WORKTREE badges light up, plus a few
  // local-only and remote-only rows for the kind icons.
  list_branches_detailed: () => {
    const now = Math.floor(Date.now() / 1000);
    const DAY = 86_400;
    return [
      {
        name: "main",
        last_commit_unix: now - 2 * DAY,
        is_local: true,
        is_remote: true,
        is_head: false,
      },
      // The mock project is "on" a feature branch, not main — that's what
      // the composer's base-branch pill should show for a current-checkout
      // thread.
      {
        name: "feature/auth-refactor",
        last_commit_unix: now - 3 * DAY,
        is_local: true,
        is_remote: true,
        is_head: true,
      },
      {
        name: "fix/sidebar-flicker",
        last_commit_unix: now - 5 * DAY,
        is_local: true,
        is_remote: false,
        is_head: false,
      },
      {
        name: "feature/40-dev-mock-tauri-runtime",
        last_commit_unix: now - 8 * DAY,
        is_local: true,
        is_remote: true,
        is_head: false,
      },
      {
        name: "chore/port-detection",
        last_commit_unix: now - 12 * DAY,
        is_local: true,
        is_remote: false,
        is_head: false,
      },
      {
        name: "feature/75-chat-channel",
        last_commit_unix: now - 15 * DAY,
        is_local: true,
        is_remote: true,
        is_head: false,
      },
      {
        name: "agent/094b1560",
        last_commit_unix: now - 21 * DAY,
        is_local: true,
        is_remote: false,
        is_head: false,
      },
      {
        name: "feature-208-address-and-sector-support",
        last_commit_unix: now - 35 * DAY,
        is_local: false,
        is_remote: true,
        is_head: false,
      },
      {
        name: "feature-189-search-history-delete",
        last_commit_unix: now - 38 * DAY,
        is_local: false,
        is_remote: true,
        is_head: false,
      },
      {
        name: "fix-prod-dockerfile",
        last_commit_unix: now - 44 * DAY,
        is_local: false,
        is_remote: true,
        is_head: false,
      },
      {
        name: "feature-186-roleGuard",
        last_commit_unix: now - 60 * DAY,
        is_local: false,
        is_remote: true,
        is_head: false,
      },
    ];
  },

  // ── Workspace config / scripts (sidebar setup banner, default-branch
  //    cache) ──
  get_default_branch: () => "main",
  // No mock project has a `.codemux/config.json`; like the backend, that
  // reads as null, so the DB scripts below are the effective config.
  get_workspace_config: () => null,
  get_project_scripts: (a) => mockProjectScripts.get(a.path as string) ?? {
    setup: [],
    teardown: [],
    run: null,
    worktree_includes: [],
  },
  get_project_scripts_for_review: (a) => ({
    ...(handlers.get_project_scripts(a) as ProjectScripts),
    review_id: `fixture-project:${a.path}`,
  }),
  discard_project_scripts_review: () => null,
  // Kept in memory so the titlebar Run button flips from "Set Run" to
  // "Run" after a command is picked in its popover.
  set_project_scripts: (a) => {
    mockProjectScripts.set(a.path as string, a.scripts as ProjectScripts);
    return null;
  },
  set_project_run_script: (a) => {
    mockProjectScripts.set(a.path as string, {
      ...(handlers.get_project_scripts(a) as ProjectScripts),
      run: a.run as string,
    });
    return null;
  },
  detect_run_candidates: () => [
    { command: "npm run dev", source: "package.json" },
    { command: "npm run start", source: "package.json" },
    { command: "npm run tauri:dev", source: "package.json" },
    { command: "cargo run", source: "Cargo.toml" },
  ],
  // ── Terminal (the body is out of scope per issue #40, but the mount
  //    MUST NOT crash). `get_terminal_status` is the load-bearing one:
  //    TerminalPane writes whatever it returns into a ref that the next
  //    render reads, so a `null` here poisons the render and black-screens
  //    the app. Return a valid "ready" payload (hides the loading
  //    overlay), then push a one-shot "(mock terminal)" banner through
  //    the PTY output channel so the pane reads as an intentional mock
  //    rather than a dead black box. ──
  get_terminal_status: (a) => {
    const session = appState.terminal_sessions.find((t) => t.session_id === a.sessionId);
    // A shell exited through the mock line echo stays exited across remounts,
    // like the backend's runtime-less answer.
    if (session?.state === "exited") {
      return {
        session_id: a.sessionId as string,
        restart_token: mockRestartToken(a.sessionId as string),
        state: "exited",
        message: session.last_message,
        exit_code: session.exit_code,
      };
    }
    return {
      session_id: a.sessionId as string,
      restart_token: mockRestartToken(a.sessionId as string),
      state: "ready",
      message: null,
      exit_code: null,
    };
  },
  attach_pty_output: (a) => {
    const sessionId = a.sessionId as string;
    // Newest attach wins: a fresh Channel has an empty ordering buffer,
    // so nextIndex resets to 0. The mount banner is the first frame.
    const entry: MockPtyChannelEntry = { channel: a.channel, nextIndex: 0 };
    ptyChannels.set(sessionId, entry);
    ptyChannelPush(entry, MOCK_TERMINAL_BANNER);
    // Mint a real generation like the desktop backend + web-remote
    // dispatch do, so `detach/pause/resumePtyOutput` are exercised with a
    // concrete token instead of `undefined`.
    return ++ptyOutputGeneration;
  },
  resize_pty: () => undefined,
  write_to_pty: (a) => {
    mockShellInput(a.sessionId as string, String(a.data ?? ""));
    return undefined;
  },
  restart_terminal_session: (a) => {
    const sessionId = a.sessionId as string;
    if (a.expectedRestartToken !== undefined && a.expectedRestartToken !== mockRestartToken(sessionId)) {
      return false;
    }
    const token = `restart:${++nextPtyRestartToken}`;
    ptyRestartTokens.set(sessionId, token);
    ptyLineBuffers.delete(sessionId);
    setMockSessionState(sessionId, "ready", null, null);
    emitEvent("terminal-status", {
      session_id: sessionId,
      restart_token: token,
      state: "ready",
      message: null,
      exit_code: null,
    });
    return true;
  },
  detach_pty_output: (a) => {
    ptyChannels.delete(a.sessionId as string);
    return undefined;
  },
  pause_pty_output: () => undefined,
  resume_pty_output: () => undefined,
  // Twin of `terminal_session_cwds`: the real backend readlinks
  // `/proc/<pid>/cwd` for each session's shell. There is no shell here, so
  // the faithful answer is the session's own recorded directory — sessions
  // the mock doesn't know are omitted, exactly as the real command omits
  // remote/exited ones. To see a non-root cwd hint in the dev UI, push an
  // OSC 7 sequence through the pty stream (see `mockEmitOsc7` below); that
  // exercises the real production handler rather than a mock shortcut.
  terminal_session_cwds: (a) => {
    const ids = new Set((a.sessionIds as string[]) ?? []);
    const out: Record<string, string> = {};
    for (const session of appState.terminal_sessions) {
      if (ids.has(session.session_id) && session.cwd) {
        out[session.session_id] = session.cwd;
      }
    }
    return out;
  },
  // Twin of `terminal_foreground_jobs`. There is no shell here, so the
  // port-detection workspace's terminal plays a running dev server and every
  // other session sits at its prompt. Override per session with
  // `window.__codemuxTerminalMock.setForegroundJob(sessionId, "cargo" | null)`.
  terminal_foreground_jobs: (a) => {
    const out: Record<string, string> = {};
    const ports = findWorkspace("ws-codemux-ports");
    const portsSessions = new Set(
      (ports?.surfaces ?? []).flatMap((surface) =>
        leafPaneNodes(surface.root).flatMap((node) =>
          node.kind === "terminal" ? [node.session_id] : [],
        ),
      ),
    );
    for (const id of (a.sessionIds as string[]) ?? []) {
      const job = mockForegroundJobs.has(id)
        ? mockForegroundJobs.get(id)
        : portsSessions.has(id)
          ? "node"
          : null;
      if (job) out[id] = job;
    }
    return out;
  },
  clear_agent_status: () => undefined,

  // ── Terminal scrollback (issue #128) — faithful two-store twin of
  //    `src-tauri/src/scrollback.rs`; see the store section above. ──
  save_terminal_scrollback: (a) => {
    const payload = a.payload as ScrollbackPayload;
    writeScrollbackDisk(payload);
    logScrollback(
      `save session=${shortId(payload.session_id)} bytes=${approxByteLen(payload.data)} tail=${tailOf(payload.data)}`,
    );
    return undefined;
  },
  get_terminal_scrollback: (a) => {
    const workspaceId = a.workspaceId as string;
    const paneId = a.paneId as string;
    const entry = scrollbackDisk.get(diskKey(workspaceId, paneId));
    if (!entry) {
      logScrollback(
        `get ws=${shortId(workspaceId)} pane=${shortId(paneId)} -> miss`,
      );
      return null;
    }
    logScrollback(
      `get ws=${shortId(workspaceId)} pane=${shortId(paneId)} -> hit bytes=${approxByteLen(entry.payload.data)}`,
    );
    return buildScrollbackRestore(entry);
  },
  cache_terminal_scrollback: (a) => {
    const payload = a.payload as ScrollbackPayload;
    scrollbackCache.set(payload.session_id, payload);
    logScrollback(
      `cache session=${shortId(payload.session_id)} bytes=${approxByteLen(payload.data)} alt=${payload.alternate_buffer} tail=${tailOf(payload.data)}`,
    );
    return undefined;
  },
  uncache_terminal_scrollback: (a) => {
    const sessionId = a.sessionId as string;
    scrollbackCache.delete(sessionId);
    logScrollback(`uncache session=${shortId(sessionId)}`);
    return undefined;
  },
  flush_scrollback_cache: () => {
    // Drain the cache; write only non-empty payloads to the disk store
    // (empty ones are useless to restore from) — mirrors
    // `flush_cache_to_disk`. Returns the count actually written.
    let saved = 0;
    for (const payload of scrollbackCache.values()) {
      if (payload.data.length > 0) {
        writeScrollbackDisk(payload);
        saved++;
      }
    }
    scrollbackCache.clear();
    logScrollback(`flush -> ${saved}`);
    return saved;
  },

  // ── Changes panel (git status) ──
  // Shape-safe stubs: the panel expects an ARRAY from get_git_status —
  // the `list_*`-only default of `null` crashes `files.filter(...)`.
  // Empty status = "Working tree clean" for git workspaces, and lets
  // the non-git `scratchpad` seed exercise the "Not a git repository"
  // empty state (`is_git: false` → showNoGitState).
  // …with one exception: the checkout the create-pull-request form opens
  // from has uncommitted work, because the form's warning row is only
  // reachable when something is actually uncommitted.
  get_git_status: (a) =>
    String(a.path ?? "") === MOCK_CREATE_PR_PATH ? structuredClone(mockDirtyFiles) : [],
  get_git_diff: (a) => ({
    diff: String(a.path ?? "") === MOCK_CREATE_PR_PATH ? mockFileDiff(String(a.file ?? "")) : "",
    truncated: false,
  }),
  get_base_branch_file_diff: () => ({ diff: "", truncated: false }),
  git_stage_files: (a) => setMockStaged(a.path, a.files, true),
  git_unstage_files: (a) => setMockStaged(a.path, a.files, false),
  get_merge_state: () => null,
  check_claude_available: () => false,

  // ── Initialize Git (non-git project affordance) ──
  // These three let the "Initialize Git" click be exercised end-to-end
  // in browser dev against the non-git `scratchpad` seed: the probe
  // reports it as non-git, the bare-init mutator flips its `is_git` flag
  // and re-emits, and the follow-up refresh is a no-op (the flag already
  // flipped).
  //
  // `check_is_git_repo` returns false only for the `scratchpad` seed
  // (`src/dev/mock-fixtures.ts`), true for every real git project.
  check_is_git_repo: (a) => !String(a.path ?? "").endsWith("/scratchpad"),

  // Bare `git init` (no stage/commit) — flip `is_git` on every workspace
  // rooted at the given path so the UI swaps the affordance for the
  // normal git surfaces without waiting for a poll.
  init_git_repo_no_commit: (a) => {
    const path = String(a.path ?? "");
    let mutated = false;
    for (const ws of appState.workspaces) {
      if ((ws.project_root ?? ws.cwd) === path) {
        ws.is_git = true;
        mutated = true;
      }
    }
    if (mutated) emitAppState();
    return "Repository initialized";
  },
  // No-op: the init handler above already flipped the flag + re-emitted.
  refresh_workspace_git_info: () => undefined,

  // Fake `git clone` that streams realistic `git-clone-progress` events
  // over ~5s, then resolves with the target dir — so the Add project
  // sheet's clone progress UI is demoable in `npm run dev` without a real remote.
  // Mirrors src-tauri/src/commands/git.rs:GitCloneProgress (camelCase).
  // Like the backend it expands `~` and refuses relative targets; a URL
  // containing "fail" fails partway through, to show the inline error.
  git_clone_repo: async (a) => {
    const targetDir = expandMockTilde(String(a.targetDir ?? `${MOCK_HOME_DIR}/projects/cloned`));
    if (!targetDir.startsWith("/")) {
      throw `Choose an absolute location for the project, not "${targetDir}"`;
    }
    const emit = (phase: string, percent: number | null, detail: string) =>
      emitEvent("git-clone-progress", {
        targetDir,
        phase,
        percent,
        detail,
      });
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    emit("Cloning", null, `Cloning into '${targetDir.split("/").pop()}'...`);
    await sleep(500);
    for (const pct of [20, 55, 88, 100]) {
      emit(
        "Counting objects",
        pct,
        `remote: Counting objects: ${pct}% (2934/2934)`,
      );
      await sleep(300);
    }
    if (String(a.url ?? "").includes("fail")) {
      throw "git clone failed: remote: Repository not found.\nfatal: repository not found";
    }
    // Receiving objects climbs 5%→96% with a throughput detail line.
    for (const pct of [5, 23, 47, 68, 84, 96]) {
      const mib = ((pct / 100) * 42).toFixed(2);
      emit(
        "Receiving objects",
        pct,
        `Receiving objects: ${pct}% (${Math.round((pct / 100) * 2934)}/2934), ${mib} MiB | 1.20 MiB/s`,
      );
      await sleep(500);
    }
    emit("Resolving deltas", 100, "Resolving deltas: 100% (1420/1420), done.");
    await sleep(300);
    return targetDir;
  },
  // New empty project: same location rules as the backend; a name
  // containing "fail" is refused as an existing folder.
  create_empty_repo: async (a) => {
    const parentDir = expandMockTilde(String(a.parentDir ?? ""));
    const name = String(a.name ?? "");
    if (!parentDir.startsWith("/")) {
      throw `Choose an absolute location for the project, not "${parentDir}"`;
    }
    await new Promise((r) => setTimeout(r, 400));
    if (name.includes("fail")) {
      throw `${parentDir}/${name} already exists and isn't empty. Pick another name.`;
    }
    return `${parentDir}/${name}`;
  },

  // Project onboarding's setup checklist. The default `null` fallback
  // threw inside the wizard's mount load, so the agent picker never filled.
  detect_package_manager: () => [
    { id: "npm-install", label: "Install dependencies (npm)", command: "npm install", enabled: true },
    { id: "copy-env", label: "Copy .env from root", command: "cp \"$CODEMUX_ROOT_PATH/.env\" .env", enabled: false },
  ],

  // ── Deferred worktree first-send (Thread Scope) ──
  //
  // Faithfully reproduces the async race the fix targets: the new
  // worktree workspace is RETURNED synchronously from the invoke, but
  // only reaches the app-store via an ASYNCHRONOUS `app-state-changed`
  // emit (a macrotask later) — so a synchronous store read-back right
  // after the invoke resolves misses, exactly like the real Tauri
  // runtime. The workspace carries a DISTINCT cwd (the sibling worktree
  // path, not the repo root) so root-vs-worktree is observable in dev.
  generate_branch_name: (a) => {
    const slug = String(a.prompt ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .split("-")
      .slice(0, 4)
      .join("-");
    return slug || "mock-branch";
  },
  generate_random_branch_name: () =>
    `mock-worktree-${Math.random().toString(36).slice(2, 8)}`,
  generate_workspace_title: (a) => {
    const words = String(a.prompt ?? "").match(/[A-Za-z0-9]+/g) ?? [];
    const title = words
      .slice(0, 5)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ");
    return title || null;
  },
  materialize_chat_workspace: (a) => {
    const cwd = String(a.cwd);
    const ws = buildWorktreeWorkspace(cwd, cwd.split("/").pop() ?? "Chat");
    ws.cwd = cwd;
    ws.project_root = cwd;
    ws.worktree_path = null;
    const root = ws.surfaces[0].root;
    if (root.kind === "agent_chat") {
      const chat = a.initialChat as { provider: AgentChatProviderKind; thread_id: string };
      root.cwd = cwd;
      root.provider = chat.provider;
      root.thread_id = chat.thread_id;
    }
    appState = { ...appState, workspaces: [...appState.workspaces, ws] };
    emitAppState();
    return { workspace_id: ws.workspace_id, cwd, adopted: false };
  },
  // A thread that runs on a device: the checkout and worktree live there,
  // and the local workspace is an attach-only window onto that path.
  create_workspace_on_host: (a) => {
    const projectPath = a.projectPath == null ? null : String(a.projectPath);
    const branch = a.branch == null ? "main" : String(a.branch);
    const projectName = projectPath?.split("/").filter(Boolean).pop() ?? null;
    const cwd = projectName
      ? `${MOCK_REMOTE_HOME}/.codemux/worktrees/${projectName}/${branch}`
      : MOCK_REMOTE_HOME;
    const ws = buildWorktreeWorkspace(projectPath ?? cwd, projectName ? branch : "Home");
    ws.cwd = cwd;
    ws.project_root = projectPath;
    ws.worktree_path = null;
    ws.git_branch = projectName ? branch : null;
    ws.workspace_kind = projectName ? (a.newBranch ? "worktree" : "main") : null;
    ws.host_id = Number(a.hostId);
    ws.attach_only = true;
    ws.remote_cwd = cwd;
    const root = ws.surfaces[0].root;
    if (root.kind === "agent_chat") {
      root.cwd = cwd;
      const chat = a.initialChat as
        | { provider: AgentChatProviderKind; thread_id: string }
        | undefined;
      if (chat) {
        root.provider = chat.provider;
        root.thread_id = chat.thread_id;
      }
    }
    appState = { ...appState, workspaces: [...appState.workspaces, ws] };
    emitAppState();
    return { workspace_id: ws.workspace_id, cwd, adopted: false };
  },
  create_worktree_workspace: (a) => {
    // Mirror the backend's rejections so the New Workspace dialog's
    // failure recovery can be exercised: a non-git folder always fails,
    // and `?worktreeFail=1` makes every worktree create fail like git does
    // when the target path is already taken.
    const repoPath = String(a.repoPath ?? "");
    if (repoPath.endsWith("/scratchpad")) {
      throw new Error(`Not a git repository: ${repoPath}`);
    }
    if (new URLSearchParams(location.search).get("worktreeFail") === "1") {
      throw new Error(
        `fatal: '${MOCK_HOME_DIR}/.codemux/worktrees/codemux/${String(a.branch ?? "")}' already exists`,
      );
    }
    const ws = buildWorktreeWorkspace(
      String(a.repoPath ?? `${MOCK_HOME_DIR}/projects/codemux`),
      String(a.branch ?? "mock-branch"),
    );
    if (a.layout === "empty" && !a.initialChat) {
      ws.tabs = [];
      ws.surfaces = [];
      ws.active_tab_id = "";
      ws.active_surface_id = "";
    }
    if (a.initialChat && ws.surfaces[0].root.kind === "agent_chat") {
      const chat = a.initialChat as { provider: AgentChatProviderKind; thread_id: string };
      ws.surfaces[0].root.provider = chat.provider;
      ws.surfaces[0].root.thread_id = chat.thread_id;
    }
    ws.base_branch = a.newBranch ? String(a.base ?? "main") : null;
    // The host has created it when invoke resolves; only delivery of the
    // snapshot is asynchronous. Follow-up rename/activate must find it.
    appState = { ...appState, workspaces: [...appState.workspaces, ws] };
    setTimeout(() => emitAppState(), 0);
    return {
      workspace_id: ws.workspace_id,
      cwd: ws.cwd,
      adopted: false,
      initial_tab_id: ws.tabs[0]?.tab_id ?? null,
    };
  },
  import_worktree_workspace: (a) => {
    const path = String(a.worktreePath ?? "");
    const branch = String(a.branch ?? "mock-branch");
    const ws = buildWorktreeWorkspace(path, branch);
    ws.cwd = path;
    ws.worktree_path = path;
    if (a.layout === "empty") {
      ws.tabs = [];
      ws.surfaces = [];
      ws.active_tab_id = "";
      ws.active_surface_id = "";
    }
    appState = { ...appState, workspaces: [...appState.workspaces, ws] };
    emitAppState();
    return ws.workspace_id;
  },
  // Reuses the Home workspace or adds one rooted at the mock home dir, so
  // flows that open something "in Home" (the provider sign-in terminal)
  // work in `npm run dev`.
  get_or_create_home_workspace: () => {
    const existing = appState.workspaces.find((w) => w.workspace_type === "home");
    if (existing) return existing.workspace_id;
    const ws: WorkspaceSnapshot = {
      ...buildWorktreeWorkspace(MOCK_HOME_DIR, "main"),
      title: "Home",
      workspace_type: "home",
      cwd: MOCK_HOME_DIR,
      worktree_path: null,
      project_root: MOCK_HOME_DIR,
      workspace_kind: null,
    };
    appState = { ...appState, workspaces: [...appState.workspaces, ws] };
    setTimeout(() => emitAppState(), 0);
    return ws.workspace_id;
  },
  activate_tab: (a) => {
    const ws = findWorkspace(a.workspaceId);
    const tab = ws?.tabs.find((candidate) => candidate.tab_id === a.tabId);
    if (!ws || !tab) return undefined;
    appState = {
      ...appState,
      workspaces: appState.workspaces.map((candidate) => candidate.workspace_id === ws.workspace_id
        ? { ...candidate, active_tab_id: tab.tab_id, active_surface_id: tab.surface_id ?? candidate.active_surface_id }
        : candidate),
    };
    emitAppState();
    return undefined;
  },
  reorder_tabs: (a) => {
    const order = (a.tabIds as string[]) ?? [];
    replaceWorkspace(a.workspaceId as string, (ws) => ({
      tabs: [...ws.tabs].sort(
        (x, y) => order.indexOf(x.tab_id) - order.indexOf(y.tab_id),
      ),
    }));
    emitAppState();
    return undefined;
  },
  // Both replace the workspace object rather than mutating it, so the
  // store's structural sharing sees the change.
  rename_tab: (a) => {
    const ws = findWorkspace(a.workspaceId);
    if (!ws?.tabs.some((t) => t.tab_id === a.tabId)) {
      throw new Error(`No tab found for ${a.tabId}`);
    }
    const next: WorkspaceSnapshot = {
      ...ws,
      tabs: ws.tabs.map((t) => (t.tab_id === a.tabId ? { ...t, title: String(a.title) } : t)),
    };
    appState = {
      ...appState,
      workspaces: appState.workspaces.map((w) => (w === ws ? next : w)),
    };
    emitAppState();
    return undefined;
  },
  close_tab: (a) => {
    const ws = findWorkspace(a.workspaceId);
    if (!ws) throw new Error(`No workspace found for ${a.workspaceId}`);
    const idx = ws.tabs.findIndex((t) => t.tab_id === a.tabId);
    if (idx < 0) throw new Error(`No tab found for ${a.tabId}`);
    const closed = ws.tabs[idx];
    const tabs = ws.tabs.filter((t) => t !== closed);
    // Like the backend, drop the terminal and browser sessions the tab owned.
    const removedSessions = new Set<string>();
    const removedBrowsers = new Set<string>(closed.browser_id ? [closed.browser_id] : []);
    const removedPaneIds = new Set<string>();
    for (const surface of ws.surfaces) {
      if (surface.surface_id !== closed.surface_id) continue;
      for (const node of leafPaneNodes(surface.root)) {
        removedPaneIds.add(node.pane_id);
        if (node.kind === "terminal") removedSessions.add(node.session_id);
        if (node.kind === "browser") removedBrowsers.add(node.browser_id);
      }
    }
    const next: WorkspaceSnapshot = {
      ...ws,
      tabs,
      surfaces: ws.surfaces.filter((s) => s.surface_id !== closed.surface_id),
    };
    // Same successor rule as the backend: the next tab, else the previous.
    if (ws.active_tab_id === closed.tab_id) {
      const successor = tabs[Math.min(idx, tabs.length - 1)];
      next.active_tab_id = successor?.tab_id ?? "";
      next.active_surface_id = successor
        ? (successor.surface_id ?? ws.active_surface_id)
        : "";
    }
    appState = {
      ...appState,
      workspaces: appState.workspaces.map((w) => (w === ws ? next : w)),
      terminal_sessions: appState.terminal_sessions.filter(
        (s) => !removedSessions.has(s.session_id),
      ),
      browser_sessions: appState.browser_sessions.filter(
        (b) => !removedBrowsers.has(b.browser_id),
      ),
      pane_statuses: Object.fromEntries(
        Object.entries(appState.pane_statuses).filter(([id]) => !removedPaneIds.has(id)),
      ),
    };
    emitAppState();
    return undefined;
  },
  /**
   * A real extra terminal tab, so an agent handoff is visible in dev.
   *
   * The handoff opens a fresh tab and then applies the preset to it, so a
   * mock that returned a bare id would hide the terminal in the browser.
   */
  create_tab: (a) => {
    const ws = findWorkspace(a.workspaceId);
    if (ws && a.kind === "editor") {
      const tabId = `tab-mock-editor-${++mockTabSeq}`;
      replaceWorkspace(ws.workspace_id, () => ({
        tabs: [...ws.tabs, { tab_id: tabId, kind: "editor", title: "Editor", surface_id: null, browser_id: null, icon: null }],
        active_tab_id: tabId,
      }));
      emitAppState();
      return tabId;
    }
    if (!ws || a.kind !== "terminal") return `tab-mock-${Date.now()}`;
    const n = ++mockTabSeq;
    const paneId = `pane-mock-tab-${n}`;
    const surfaceId = `surface-mock-tab-${n}`;
    const tabId = `tab-mock-tab-${n}`;
    const sessionId = `sess-mock-tab-${n}`;
    // Twin of `next_terminal_tab_title`: lowest unused number, with the
    // default "Terminal" tab counting as 1 and Agent Chat tabs ignored.
    const used = new Set(
      ws.tabs.map((t) => (t.title === "Terminal" ? 1 : Number(/^Terminal (\d+)$/.exec(t.title)?.[1]))),
    );
    let next = 1;
    while (used.has(next)) next++;
    const label = `Terminal ${next}`;

    ws.surfaces.push({
      surface_id: surfaceId,
      title: label,
      root: { kind: "terminal", pane_id: paneId, session_id: sessionId, title: label },
      active_pane_id: paneId,
    });
    ws.tabs.push({
      tab_id: tabId,
      kind: "terminal",
      title: label,
      surface_id: surfaceId,
      browser_id: null,
      icon: null,
    });
    ws.active_tab_id = tabId;
    ws.active_surface_id = surfaceId;
    appState.terminal_sessions.push({
      session_id: sessionId,
      title: label,
      shell: "/bin/bash",
      cwd: ws.cwd,
      cols: 120,
      rows: 32,
      state: "ready",
      last_message: null,
      exit_code: null,
      original_command: null,
      adapter_captures: {},
    });
    emitAppState();
    return tabId;
  },
  /** Splits beside the pane with a fresh terminal, so split layouts (the
   *  active-pane border, the seam handles) can be exercised in dev. */
  split_pane: (a) => {
    const loc = findSurfaceForPane(a.paneId);
    if (!loc) return null;
    const n = ++mockTabSeq;
    const paneId = `pane-mock-split-${n}`;
    const sessionId = `sess-mock-split-${n}`;
    const direction = a.direction === "vertical" ? "vertical" : "horizontal";
    const root = replacePaneNode(loc.surface.root, a.paneId, (found) => ({
      kind: "split",
      pane_id: `split-mock-${n}`,
      direction,
      child_sizes: [0.5, 0.5],
      children: [
        found,
        { kind: "terminal", pane_id: paneId, session_id: sessionId, title: "Terminal" },
      ],
    }));
    appState.terminal_sessions.push({
      session_id: sessionId,
      title: "Terminal",
      shell: "/bin/bash",
      cwd: loc.workspace.cwd,
      cols: 120,
      rows: 32,
      state: "ready",
      last_message: null,
      exit_code: null,
      original_command: null,
      adapter_captures: {},
    });
    patchSurface(loc.surface, { root, active_pane_id: paneId });
    return paneId;
  },
  resize_split: (a) => {
    const loc = findSurfaceForPane(a.paneId);
    if (!loc || !Array.isArray(a.childSizes)) return undefined;
    const childSizes = a.childSizes as number[];
    patchSurface(loc.surface, {
      root: replacePaneNode(loc.surface.root, a.paneId, (found) =>
        found.kind === "split" ? { ...found, child_sizes: childSizes } : found,
      ),
    });
    return undefined;
  },
  agent_chat_create_pane: (a) => {
    const ws = findWorkspace(a.workspaceId);
    const threadId = typeof a.threadId === "string" ? a.threadId : null;
    // Idempotent on the pre-minted thread id: a pane here already bound
    // to it is returned instead of duplicated, so two clients racing the
    // same draft promotion land on one pane.
    if (ws && threadId) {
      for (const surface of ws.surfaces) {
        for (const node of leafPaneNodes(surface.root)) {
          if (node.kind === "agent_chat" && node.thread_id === threadId) {
            // Reuse still has to put the pane on screen, exactly as the
            // create path below does: a pane that already lives in another
            // tab would otherwise resolve to something the caller cannot
            // see. Mirrors the backend's create-or-reuse.
            // Background creation preserves desktop selection, but the
            // target workspace still selects the reused pane and its tab.
            surface.active_pane_id = node.pane_id;
            ws.active_surface_id = surface.surface_id;
            const tab = ws.tabs.find(
              (candidate) => candidate.surface_id === surface.surface_id,
            );
            if (tab) ws.active_tab_id = tab.tab_id;
            if (a.select !== false) {
              appState = {
                ...appState,
                active_workspace_id: ws.workspace_id,
              };
            }
            emitAppState();
            return node.pane_id;
          }
        }
      }
    }
    // `NewTab` gets its own tab, as in the backend (reopening a closed chat
    // lands here with the chat's old thread id).
    if (ws && a.launchMode === "new_tab") {
      const n = ++mockTabSeq;
      const paneId = `pane-mock-chat-${n}`;
      const surfaceId = `surface-mock-chat-${n}`;
      const tabId = `tab-mock-chat-${n}`;
      replaceWorkspace(ws.workspace_id, () => ({
        surfaces: [
          ...ws.surfaces,
          {
            surface_id: surfaceId,
            title: "Agent Chat",
            active_pane_id: paneId,
            root: {
              kind: "agent_chat",
              pane_id: paneId,
              title: "Agent Chat",
              thread_id: threadId,
              provider: (a.provider as AgentChatProviderKind | null) ?? null,
              cwd: (a.cwd as string | null) ?? null,
            },
          },
        ],
        tabs: [
          ...ws.tabs,
          {
            tab_id: tabId,
            kind: "terminal",
            title: "Agent Chat",
            surface_id: surfaceId,
            browser_id: null,
            icon: null,
          },
        ],
        active_tab_id: tabId,
        active_surface_id: surfaceId,
      }));
      if (a.select !== false) {
        appState = { ...appState, active_workspace_id: ws.workspace_id };
      }
      emitAppState();
      return paneId;
    }
    // The deferred worktree workspace already carries a fresh
    // agent_chat pane (empty thread); bind the session to it. Falls
    // back to a synthetic id for any other workspace.
    const root = ws?.surfaces?.[0]?.root;
    if (root && root.kind === "agent_chat") {
      // Publish it already bound when the caller pre-minted a thread id,
      // so no client ever sees this pane unbound and starts a rival
      // session on it.
      if (threadId) {
        root.thread_id = threadId;
        root.provider = (a.provider as AgentChatProviderKind | null) ?? root.provider;
        emitAppState();
      }
      return root.pane_id;
    }
    return `pane-mock-${Date.now()}`;
  },

  // ── Mutators: patch in-memory state + re-emit ──
  //
  // Activation ships an `active_workspace` delta, not the full snapshot,
  // mirroring the real backend so the mock sweep exercises the delta path
  // (`applyDeltaToSnapshot` + pending confirmation). The mock's own copy is
  // mutated identically so any later full emit (rename, close, …) agrees
  // with what the renderer already derived from the delta.
  touch_workspace: (a) => {
    if (!findWorkspace(a.workspaceId)) throw new Error(`No workspace found for ${a.workspaceId}`);
  },
  activate_pane: (a) => {
    const paneId = String(a.paneId ?? "");
    for (const workspace of appState.workspaces) {
      const surface = workspace.surfaces.find((s) => leafPaneIds(s.root).includes(paneId));
      if (!surface) continue;
      workspace.active_surface_id = surface.surface_id;
      const tab = workspace.tabs.find((t) => t.surface_id === surface.surface_id);
      if (tab) workspace.active_tab_id = tab.tab_id;
      // Fresh workspace and surface objects, so a split's active-pane border
      // re-renders: the store keeps references that did not change.
      patchSurface(surface, { active_pane_id: paneId });
      return undefined;
    }
    return undefined;
  },
  activate_workspace: (a) => {
    const target = findWorkspace(a.workspaceId);
    if (!target) return undefined;
    const now = Date.now();
    const previousId = appState.active_workspace_id || null;
    const previous = previousId ? findWorkspace(previousId) : undefined;
    const previousLastVisited =
      previous && previousId !== target.workspace_id ? now : null;
    const surface = target.surfaces.find(
      (candidate) => candidate.surface_id === target.active_surface_id,
    );
    const clearedReviewPaneIds: string[] = [];
    if (surface) {
      for (const paneId of leafPaneIds(surface.root)) {
        if (appState.pane_statuses[paneId] === "review") {
          clearedReviewPaneIds.push(paneId);
        }
      }
    }
    // Apply to the mock's state exactly as the delta tells the renderer to.
    // Patched workspaces are fresh objects, never mutated in place: the
    // store receives the mock's own references, and memoised rows only
    // re-render when the reference they hold changes.
    const pane_statuses = { ...appState.pane_statuses };
    for (const paneId of clearedReviewPaneIds) delete pane_statuses[paneId];
    appState = {
      ...appState,
      active_workspace_id: target.workspace_id,
      workspaces: appState.workspaces.map((ws) => {
        if (ws.workspace_id === target.workspace_id) {
          return { ...ws, last_visited_at: now, notification_count: 0 };
        }
        if (previous && previousLastVisited !== null && ws.workspace_id === previousId) {
          return { ...ws, last_visited_at: previousLastVisited };
        }
        return ws;
      }),
      pane_statuses,
      notifications: appState.notifications.map((n) =>
        n.workspace_id === target.workspace_id && !n.read
          ? { ...n, read: true }
          : n,
      ),
    };
    emitAppStateDelta({
      domain: "active_workspace",
      workspace_id: target.workspace_id,
      previous_workspace_id: previousId,
      last_visited_at: now,
      previous_last_visited_at: previousLastVisited,
      cleared_review_pane_ids: clearedReviewPaneIds,
    });
    return undefined;
  },
  rename_workspace: (a) => {
    const ws = findWorkspace(a.workspaceId);
    if (ws && typeof a.title === "string") {
      ws.title = a.title;
      emitAppState();
    }
    return undefined;
  },
  set_workspace_muted: (a) => {
    const ws = findWorkspace(a.workspaceId);
    if (ws) {
      ws.notifications_muted = Boolean(a.muted);
      emitAppState();
    }
    return undefined;
  },
  set_workspace_pinned: (a) => {
    const ws = findWorkspace(a.workspaceId);
    if (!ws) return Promise.reject(new Error(`No workspace found for ${String(a.workspaceId)}`));
    const pinned = Boolean(a.pinned);
    if (pinned === (ws.pinned_at != null)) return undefined;
    replaceWorkspace(ws.workspace_id, () => ({ pinned_at: pinned ? Date.now() : null }));
    emitAppState();
    return undefined;
  },
  close_workspace: (a) => removeWorkspace(a.workspaceId),
  close_workspace_with_worktree: (a) => {
    const ws = findWorkspace(a.workspaceId);
    if (ws && a.removeWorktree === true) {
      // Mirror the real backend's guards: the protected repo root is
      // never destructively deletable, and a dirty worktree requires an
      // explicit force (the /use force/i message drives the delete
      // dialog's escalation state).
      if (ws.protected === true) {
        return Promise.reject(
          "This workspace is the protected repo root — its files can't be deleted. Archive it instead.",
        );
      }
      if (a.forceDelete !== true && ws.git_changed_files > 0) {
        return Promise.reject(
          `Worktree has ${ws.git_changed_files} uncommitted change(s). Use force to override.`,
        );
      }
    }
    return removeWorkspace(a.workspaceId);
  },

  // ── Workspace archive ──
  //
  // Twin of the Rust archive commands: archive moves a live workspace
  // into `archived_workspaces` (files untouched), unarchive rebuilds a
  // workspace row and activates it, delete drops the entry (respecting
  // the protected refusal and the dirty-worktree force escalation).
  archive_workspace: (a) => {
    const ws = findWorkspace(a.workspaceId);
    if (!ws) return Promise.reject("Workspace not found.");
    if (ws.attach_only === true) {
      return Promise.reject(
        "Attach-in-place workspaces can't be archived — close them from the workspaces overview.",
      );
    }
    // Mirror the backend's remote refusal: a workspace pushed to a host
    // (host_id set) can't be archived locally — the plain close is its
    // removal path (it stays available on its host in the overview).
    if (ws.host_id !== null && ws.host_id !== undefined) {
      return Promise.reject(
        "Remote workspaces can't be archived — they're managed from the Devices page. Pull the workspace back to this device first.",
      );
    }
    const archiveId = `arch-${ws.workspace_id}-${++archiveSeq}`;
    const entry: ArchivedWorkspaceSnapshot = {
      archive_id: archiveId,
      workspace_id: ws.workspace_id,
      title: ws.title,
      cwd: ws.cwd,
      worktree_path: ws.worktree_path,
      project_root: ws.project_root,
      project_uid: ws.project_uid ?? null,
      workspace_kind:
        ws.workspace_kind === "main" || ws.workspace_kind === "worktree"
          ? ws.workspace_kind
          : ws.worktree_path
            ? "worktree"
            : "main",
      git_branch: ws.git_branch,
      protected: ws.protected === true,
      is_git: ws.is_git ?? true,
      archived_at: Math.floor(Date.now() / 1000),
    };
    // A live-dirty workspace stays dirty in the archive, so deleting it
    // later exercises the force escalation just like the seeded entry.
    if (ws.git_changed_files > 0) dirtyArchivedIds.add(archiveId);
    const next = appState.workspaces.filter(
      (w) => w.workspace_id !== ws.workspace_id,
    );
    let active = appState.active_workspace_id;
    if (active === ws.workspace_id) active = next[0]?.workspace_id ?? "";
    appState = {
      ...appState,
      workspaces: next,
      active_workspace_id: active,
      archived_workspaces: [...(appState.archived_workspaces ?? []), entry],
    };
    emitAppState();
    return archiveId;
  },
  archive_workspace_without_teardown: (a) => handlers.archive_workspace(a),
  unarchive_workspace: (a) => {
    const entries = appState.archived_workspaces ?? [];
    const entry = entries.find((e) => e.archive_id === a.archiveId);
    if (!entry) {
      return Promise.reject(
        "Archive entry not found — nothing left to restore.",
      );
    }
    const ws = buildRestoredWorkspace(entry);
    appState = {
      ...appState,
      workspaces: [...appState.workspaces, ws],
      // The real backend activates the restored workspace unless told not to.
      active_workspace_id: a.select === false ? appState.active_workspace_id : ws.workspace_id,
      archived_workspaces: entries.filter((e) => e.archive_id !== a.archiveId),
    };
    emitAppState();
    return ws.workspace_id;
  },
  delete_archived_workspace: (a) => {
    const entries = appState.archived_workspaces ?? [];
    const entry = entries.find((e) => e.archive_id === a.archiveId);
    if (!entry) return Promise.reject("Archive entry not found.");
    if (entry.protected && a.deleteWorktree === true) {
      return Promise.reject(
        "This entry is a protected repo root — its files are never deleted from the archive.",
      );
    }
    if (
      a.deleteWorktree === true &&
      a.forceDelete !== true &&
      dirtyArchivedIds.has(entry.archive_id)
    ) {
      return Promise.reject(
        "Worktree has 3 uncommitted change(s). Use force to override.",
      );
    }
    dirtyArchivedIds.delete(entry.archive_id);
    appState = {
      ...appState,
      archived_workspaces: entries.filter((e) => e.archive_id !== a.archiveId),
    };
    emitAppState();
    return undefined;
  },
  pr_watch_start: (a) => {
    const threadId = a.threadId as string;
    const workspace =
      (threadId === MOCK_CHAT_THREAD_ID ? findWorkspace("ws-codemux-chat") : undefined) ??
      findWorkspace(appState.active_workspace_id);
    if (!workspace) return Promise.reject("The chat's workspace is not open");
    const prNumber = (a.prNumber as number | null) ?? workspace.pr_number;
    if (prNumber == null) return Promise.reject("This workspace has no linked pull request");
    const now = Date.now();
    const previous = prWatches.get(threadId);
    const watch: PrWatchStatus = {
      thread_id: threadId,
      workspace_id: workspace.workspace_id,
      pr_number: prNumber,
      pr_url: workspace.pr_number === prNumber ? (workspace.pr_url ?? null) : null,
      status: "active",
      max_attempts: (a.maxAttempts as number | null) ?? 3,
      attempts: 0,
      comment_streak: 0,
      head_sha: null,
      last_checked_at_ms: null,
      last_wake_at_ms: null,
      last_wake_summary: null,
      last_error: null,
      stop_reason: null,
      created_at_ms: previous?.created_at_ms ?? now,
      updated_at_ms: now,
    };
    prWatches.set(threadId, watch);
    emitEvent("pr-watch-changed", { thread_id: threadId, watch });
    return watch;
  },
  pr_watch_stop: (a) => {
    const threadId = a.threadId as string;
    const removed = prWatches.delete(threadId);
    if (removed) emitEvent("pr-watch-changed", { thread_id: threadId, watch: null });
    return removed;
  },
  pr_watch_status: (a) => prWatches.get(a.threadId as string) ?? null,
  agent_secret_requests: (a) =>
    [...mockSecretRequests.values()].filter((r) => r.thread_id === (a.threadId as string)),
  agent_secret_request_answer: (a) =>
    answerMockSecretRequest(a.requestId as string, a.answer as { type: string; secret?: string }),
  // Chat forks: same validation order and messages as `commands::chat_fork`.
  agent_chat_fork_check: (a) => {
    mockForkPlan(a.sourceThreadId as string, (a.beforeMessageId as number | null) ?? null);
    return undefined;
  },
  agent_chat_fork_thread: (a) => {
    const sourceThreadId = a.sourceThreadId as string;
    const before = (a.beforeMessageId as number | null) ?? null;
    const { source, kept } = mockForkPlan(sourceThreadId, before);
    const destination = a.destination as import("@/tauri/types").ChatForkDestination | undefined;
    const copiedHistory = !!destination || (source.provider !== "claude" && source.provider !== "codex");
    const workspace = a.workspaceId ? findWorkspace(a.workspaceId) : null;
    const threadId = `mock-fork-${mockForkRecords.size + 1}`;
    const title = `${source.title?.trim() || "Chat"} (fork)`;
    const now = new Date().toISOString();
    const record: AgentChatSessionRecord = {
      ...source,
      thread_id: threadId,
      sdk_session_id: copiedHistory ? null : `sdk-${threadId}`,
      provider: destination?.provider ?? source.provider,
      model: destination ? destination.model : source.model,
      imported_from: null,
      workspace_id: workspace?.workspace_id ?? source.workspace_id,
      cwd: workspace?.cwd ?? source.cwd,
      title,
      created_at: now,
      last_active_at: now,
    };
    const payloads = kept.map((payload) => {
      const value = JSON.parse(payload) as Record<string, unknown>;
      if (typeof value.thread_id === "string") value.thread_id = threadId;
      return JSON.stringify(value);
    });
    const boundary = payloads.length || null;
    if (copiedHistory) {
      payloads.push(JSON.stringify({
        type: "provider_switched",
        thread_id: threadId,
        from_provider: source.provider,
        from_model: source.model,
        to_provider: record.provider,
        to_model: record.model,
        handoff_kind: "direct",
        copied_history: true,
      }));
    }
    mockForkRecords.set(threadId, record);
    mockForkPayloads.set(threadId, payloads);
    mockForkOrigins.set(threadId, {
      source_thread_id: sourceThreadId,
      source_title: source.title ?? null,
      source_exists: true,
      boundary_message_id: boundary,
      copied_history: copiedHistory,
    });
    return {
      thread_id: threadId,
      provider: record.provider,
      title,
      workspace_id: record.workspace_id,
      cwd: record.cwd ?? "",
    };
  },
  delegation_local_context: (a) => mockDurableContext(a.threadId as string),
  agent_chat_fork_origin: (a) => mockForkOrigins.get(a.threadId as string) ?? null,
  agent_chat_delivery_attention: (a) => new URLSearchParams(window.location.search).get("mockScenario") === "message-provenance" && a.threadId === MOCK_CHAT_THREAD_ID
    ? [{id:"mock-unknown-delivery",message_id:"mock-unknown",state:"held_unknown",reason:"Provider acceptance could not be confirmed after restart. Automatic resend is held.",display_text:"Review the parser changes.",can_retry:false},
       {id:"mock-retry-delivery",message_id:"mock-retry",state:"rejected",reason:"The provider was unavailable before the message was sent.",display_text:"Check the Unicode boundaries.",can_retry:true}].filter(row => !mockDeliveryAcknowledged.has(row.id)) : [],
  agent_chat_acknowledge_delivery: (a) => { mockDeliveryAcknowledged.add(a.deliveryId as string); return null; },
  agent_chat_retry_delivery: (a) => { mockDeliveryAcknowledged.add(a.deliveryId as string); return null; },
  agent_chat_list_queued_turns: (a) => {
    const threadId = a.threadId as string;
    const view = (saved: boolean) => (e: MockQueuedTurn) => ({
      queued_id: e.queuedId,
      text: e.text,
      saved,
      client_nonce: e.clientNonce ?? e.queuedId,
      images: [],
    });
    return [
      ...(mockSavedQueues.get(threadId) ?? []).map(view(true)),
      ...(chatQueues.get(threadId) ?? []).map(view(false)),
    ];
  },
  agent_chat_edit_queued_turn: (a) => {
    const threadId = a.threadId as string;
    const text = String(a.text).trim();
    if (!text) throw new Error("A queued message can't be empty. Cancel it instead.");
    const item = [...(mockSavedQueues.get(threadId) ?? []), ...(chatQueues.get(threadId) ?? [])]
      .find((e) => e.queuedId === a.queuedId);
    if (!item) return false;
    item.text = text;
    emitChatEvent(threadId, { type: "queued_turn_edited", thread_id: threadId, queued_id: item.queuedId, text });
    return true;
  },
  agent_chat_move_queued_turn: (a) => {
    const threadId = a.threadId as string;
    const id = a.queuedId as string;
    const before = (a.before as string | null) ?? null;
    const saved = mockSavedQueues.get(threadId) ?? [];
    const q = saved.some((e) => e.queuedId === id) ? saved : (chatQueues.get(threadId) ?? []);
    if (!moveMockQueued(q, id, before)) return false;
    emitChatEvent(threadId, {
      type: "queued_turns_reordered",
      thread_id: threadId,
      queued_ids: q.map((e) => e.queuedId),
    });
    return true;
  },
  agent_chat_cancel_saved_queued_turn: (a) => {
    const threadId = a.threadId as string;
    const saved = mockSavedQueues.get(threadId) ?? [];
    const index = saved.findIndex((e) => e.queuedId === a.queuedId);
    if (index < 0) return false;
    saved.splice(index, 1);
    emitChatEvent(threadId, { type: "queued_turn_cancelled", thread_id: threadId, queued_id: a.queuedId as string });
    return true;
  },
  agent_chat_send_saved_queued_turn: async (a) => {
    const threadId = a.threadId as string;
    const saved = mockSavedQueues.get(threadId) ?? [];
    const index = saved.findIndex((e) => e.queuedId === a.queuedId);
    if (index < 0) throw new Error("This message is no longer saved.");
    const [item] = saved.splice(index, 1);
    const nonce = item.clientNonce ?? item.queuedId;
    const busy = chatActiveTurns.has(threadId);
    const result = await handlers.agent_chat_send_turn({
      provider: a.provider,
      input: { thread_id: threadId, text: item.text, client_nonce: nonce, delivery: a.delivery },
    }) as { queued_id: string | null; steered?: boolean };
    // The real send path fans the started turn out; that promotes the bubble.
    if (!busy && !result.queued_id) {
      emitChatEvent(threadId, { type: "user_message", thread_id: threadId, text: item.text, client_nonce: nonce });
    }
    return result;
  },

  // ── Stale worktree cleanup ──
  //
  // A fixed set of stale worktrees (one kept because it holds work);
  // removal drops the removable ones. `__codemuxMockWorktreeCleanup()`
  // fires the background sweep's toast.
  worktree_cleanup_scan: () => mockStaleWorktrees.map((w) => ({ ...w })),
  worktree_cleanup_remove: (a) => {
    const paths = new Set(Array.isArray(a.paths) ? (a.paths as string[]) : []);
    const removed = mockStaleWorktrees.filter(
      (w) => paths.has(w.path) && w.kept_because === null,
    );
    mockStaleWorktrees = mockStaleWorktrees.filter((w) => !removed.includes(w));
    return { removed, kept: [] };
  },
  worktree_cleanup_set_auto: () => undefined,

  // ── Provider accounts ──
  ...createProviderAccountsMock().handlers,
  web_remote_push_devices: () => mockPushDevices(),
  agent_chat_start_fresh_with_summary: (a) => {
    const threadId = String(a.threadId);
    const event = { type: "context_handoff", thread_id: threadId, failed_turn: a.failedTurn };
    const rows = mockThreadRows(threadId);
    const id = rows.length + 1;
    rows.push({ id, payload: JSON.stringify(event), created_at_ms: Date.now() });
    const channel = chatChannels.get(threadId);
    if (channel) chatChannelPush(channel, { thread_id: threadId, event, persisted_id: id });
  },
  // Mirrors `commands::provider_switch`: refused while the chat is busy,
  // otherwise the pane rebinds and the transcript gains the persisted
  // `provider_switched` divider (kept in the thread's rows, so a remount
  // still shows it).
  agent_chat_switch_provider: (a) => {
    const input = a.input as { thread_id: string; model: string | null };
    const threadId = input.thread_id;
    if (chatActiveTurns.has(threadId) || (chatQueues.get(threadId)?.length ?? 0) > 0) {
      throw new Error("provider_switch_refused: Wait for the current turn and any queued messages to finish, then switch providers.");
    }
    const started = handlers.agent_chat_start_session({
      paneId: a.paneId,
      provider: a.provider,
      input: a.input,
      expectedThread: threadId,
    }) as string;
    const source = handlers.agent_chat_get_session({ threadId }) as AgentChatSessionRecord | null;
    const event = {
      type: "provider_switched",
      thread_id: started,
      from_provider: a.fromProvider,
      from_model: source?.model ?? null,
      to_provider: a.provider,
      to_model: input.model,
      handoff_kind: a.utilitySelection ? "summary" : "direct",
      truncated: false,
    };
    const rows = mockThreadRows(started);
    const id = rows.length + 1;
    const payload = JSON.stringify(event);
    mockFullPayloadById.set(id, payload);
    rows.push({ id, payload, created_at_ms: Date.now() });
    // Carry the row id, as the backend does for a persisted event, so a
    // warm remount's tail read doesn't replay the divider a second time.
    const entry = chatChannels.get(started);
    if (entry) chatChannelPush(entry, { thread_id: started, event, persisted_id: id });
    return started;
  },
};

let mockStaleWorktrees: StaleWorktree[] = [
  {
    path: "/home/dev/.codemux/worktrees/codemux/feature-payments-flow",
    title: "payments-flow",
    branch: "feature/payments-flow",
    project: "codemux",
    source: "archived",
    reason: { kind: "pr_merged", number: 412 },
    kept_because: null,
  },
  {
    path: "/home/dev/.codemux/worktrees/ledger-api/fix-rounding",
    title: "fix-rounding",
    branch: "fix/rounding",
    project: "ledger-api",
    source: "closed",
    reason: { kind: "branch_merged", base: "main" },
    kept_because: null,
  },
  {
    path: "/home/dev/.codemux/worktrees/old-blog/chore-draft-cleanup",
    title: "draft-cleanup",
    branch: "chore/draft-cleanup",
    project: "old-blog",
    source: "archived",
    reason: { kind: "idle", days: 45 },
    kept_because: null,
  },
  {
    path: "/home/dev/.codemux/worktrees/vexis/spike-new-installer",
    title: "new-installer",
    branch: "spike/new-installer",
    project: "vexis",
    source: "closed",
    reason: { kind: "idle", days: 62 },
    kept_because: "2 uncommitted or untracked files",
  },
];

(
  window as unknown as { __codemuxMockWorktreeCleanup: (auto?: boolean) => string }
).__codemuxMockWorktreeCleanup = (auto = false) => {
  const removable = mockStaleWorktrees.filter((w) => w.kept_because === null);
  emitEvent("worktree-cleanup", {
    removed: auto ? removable : [],
    available: auto ? [] : removable,
  });
  return auto ? "fired the automatic-cleanup receipt" : "fired the cleanup offer";
};

/** Validate a mock fork and return the source row plus the transcript the
 *  fork keeps (row ids are one-based per thread in the mock). */
function mockForkPlan(
  sourceThreadId: string,
  before: number | null,
): { source: AgentChatSessionRecord; kept: string[] } {
  const source = handlers.agent_chat_get_session({ threadId: sourceThreadId }) as
    | AgentChatSessionRecord
    | null
    | undefined;
  if (!source) throw "This chat no longer exists.";
  if (source.imported_from) throw "This chat was imported from a CLI session and can't be forked.";
  if (chatActiveTurns.has(sourceThreadId)) {
    throw "Wait for the current turn and any queued messages to finish, then fork the chat.";
  }
  const visible = mockVisibleThreadRows(sourceThreadId).length;
  const payloads = mockThreadPayloads(sourceThreadId).slice(0, visible);
  if (before === null) return { source, kept: payloads };
  if (!mockPayloadIsUserMessage(payloads[before - 1] ?? "")) {
    throw "That message doesn't start a turn, so the chat can't be forked there.";
  }
  return { source, kept: payloads.slice(0, before - 1) };
}

// Archive entries whose (simulated) worktree is dirty: deleting them
// with forceDelete=false rejects with the /use force/i message. Seeded
// with the fixture entry so the escalation is testable on first run.
const dirtyArchivedIds = new Set<string>([MOCK_DIRTY_ARCHIVE_ID]);
let archiveSeq = 0;

/** Rebuild a live workspace row from an archive entry — the mock twin
 *  of the backend's unarchive restore. Mirrors `buildWorktreeWorkspace`'s
 *  structure (fresh thread-less agent_chat pane) with the entry's
 *  identity fields carried back over. */
function buildRestoredWorkspace(
  entry: ArchivedWorkspaceSnapshot,
): WorkspaceSnapshot {
  const n = ++archiveSeq;
  const paneId = `pane-restored-${n}`;
  const surfaceId = `surface-restored-${n}`;
  const tabId = `tab-restored-${n}`;

  const pane: PaneNodeSnapshot = {
    kind: "agent_chat",
    pane_id: paneId,
    title: entry.title,
    thread_id: null,
    provider: "claude",
    cwd: entry.cwd,
  };
  const surface: SurfaceSnapshot = {
    surface_id: surfaceId,
    title: entry.title,
    root: pane,
    active_pane_id: paneId,
  };
  const tab: TabSnapshot = {
    tab_id: tabId,
    kind: "terminal",
    title: entry.title,
    surface_id: surfaceId,
    browser_id: null,
    icon: null,
  };

  return {
    workspace_id: entry.workspace_id,
    title: entry.title,
    workspace_type: "standard",
    cwd: entry.cwd,
    is_git: entry.is_git,
    git_branch: entry.git_branch,
    git_ahead: 0,
    git_behind: 0,
    git_additions: 0,
    git_deletions: 0,
    git_changed_files: 0,
    notification_count: 0,
    latest_agent_state: null,
    worktree_path: entry.worktree_path,
    project_root: entry.project_root,
    project_uid: entry.project_uid,
    workspace_kind: entry.workspace_kind,
    protected: entry.protected,
    divergent_copy: false,
    pr_number: null,
    pr_state: null,
    pr_url: null,
    linked_issue: null,
    notifications_muted: false,
    tabs: [tab],
    active_tab_id: tabId,
    active_surface_id: surfaceId,
    surfaces: [surface],
    host_id: null,
    remote_cwd: null,
    attach_only: false,
  };
}

/** Build a `worktree`-kind workspace with a fresh (thread-less)
 *  agent_chat pane and a DISTINCT sibling-worktree cwd, mirroring the
 *  real `create_worktree_workspace` with the `"empty"` layout. Kept
 *  self-contained (mock-fixtures' builders aren't exported) so the
 *  deferred-worktree first-send path is exercisable end-to-end in
 *  `npm run dev`. */
let deferredWorktreeSeq = 0;
let mockTabSeq = 0;

/**
 * Every preset launch the dev session has performed, newest last.
 *
 * Exposed on `window` so the agent-handoff surfaces can be checked in a
 * plain browser: the question those buttons have to answer is "did the
 * composed prompt reach the thread", and this is where the answer is.
 */
const agentHandoffs: {
  workspaceId: string;
  presetId: string;
  overrideMode: string | null;
  prompt: string | null;
}[] = [];
function buildWorktreeWorkspace(
  repoPath: string,
  branch: string,
): WorkspaceSnapshot {
  const n = ++deferredWorktreeSeq;
  const repoName = repoPath.split("/").filter(Boolean).pop() ?? "repo";
  // Sibling worktree path — NOT the repo root — so a caller can tell the
  // worktree cwd apart from the parent checkout.
  const cwd = `${MOCK_HOME_DIR}/.codemux/worktrees/${repoName}/${branch}`;
  const paneId = `pane-deferred-wt-${n}`;
  const surfaceId = `surface-deferred-wt-${n}`;
  const tabId = `tab-deferred-wt-${n}`;

  const pane: PaneNodeSnapshot = {
    kind: "agent_chat",
    pane_id: paneId,
    title: branch,
    thread_id: null,
    provider: "claude",
    cwd,
  };
  const surface: SurfaceSnapshot = {
    surface_id: surfaceId,
    title: branch,
    root: pane,
    active_pane_id: paneId,
  };
  const tab: TabSnapshot = {
    tab_id: tabId,
    kind: "terminal",
    title: branch,
    surface_id: surfaceId,
    browser_id: null,
    icon: null,
  };

  return {
    workspace_id: `ws-deferred-worktree-${n}`,
    title: branch,
    workspace_type: "standard",
    cwd,
    git_branch: branch,
    git_ahead: 0,
    git_behind: 0,
    git_additions: 0,
    git_deletions: 0,
    git_changed_files: 0,
    notification_count: 0,
    latest_agent_state: null,
    worktree_path: cwd,
    project_root: repoPath,
    project_uid: null,
    workspace_kind: "worktree",
    protected: false,
    divergent_copy: false,
    pr_number: null,
    pr_state: null,
    pr_url: null,
    linked_issue: null,
    notifications_muted: false,
    tabs: [tab],
    active_tab_id: tabId,
    active_surface_id: surfaceId,
    surfaces: [surface],
    host_id: null,
    remote_cwd: null,
    attach_only: false,
  };
}

/** Drop a workspace from the in-memory snapshot, reassigning the active
 *  workspace if it was the one closed, then re-emit. */
function removeWorkspace(id: unknown): string {
  const next = appState.workspaces.filter((w) => w.workspace_id !== id);
  let active = appState.active_workspace_id;
  if (active === id) active = next[0]?.workspace_id ?? "";
  appState = { ...appState, workspaces: next, active_workspace_id: active };
  emitAppState();
  return String(id);
}

// ── Plugin routing ──────────────────────────────────────────────────

/** Sentinel returned by `routePlugin` when a command isn't a plugin
 *  command, so `invoke` can fall through to the default. */
const MISS = Symbol("mock-miss");

async function showOpenerToast(url: unknown): Promise<void> {
  const msg = `Would open: ${url}`;
  console.log(`[dev mock] openUrl →`, url);
  try {
    // Lazy-import so the mock doesn't eagerly pull sonner; the <Toaster />
    // is mounted by App, so the toast renders once the UI is up.
    const { toast } = await import("sonner");
    toast.message(msg);
  } catch {
    /* toast unavailable (pre-mount) — the console.log above suffices */
  }
}

// ── Updater scenarios ──────────────────────────────────────────────
//
// Dev builds never run the update check. `?updateMock=` opts in so the toast
// and app-menu footer states can be exercised (screenshots, manual QA):
//   appimage — in-app install; the download streams progress and succeeds
//   fail     — in-app install; the download stops at ~60% with a 404
//   pacman   — AUR install; the toast shows the yay command
//   other    — deb/rpm install; the toast points at the release page
// The check runs after the checker's usual 5s initial delay.
const updateMockScenario = new URLSearchParams(location.search).get("updateMock");
if (updateMockScenario) {
  (window as { __CODEMUX_MOCK_UPDATER__?: boolean }).__CODEMUX_MOCK_UPDATER__ = true;
}

/** Ordered frames for plugin host channels (tool install progress). */
const pluginChannelIndexes = new WeakMap<object, number>();
function pushPluginChannel(channel: unknown, message: unknown): void {
  const id = (channel as { id?: number } | undefined)?.id;
  const cb = typeof id === "number" ? callbacks.get(id) : undefined;
  if (!cb || typeof channel !== "object" || channel === null) return;
  const index = pluginChannelIndexes.get(channel) ?? 0;
  pluginChannelIndexes.set(channel, index + 1);
  cb.fn({ index, message } as unknown as never);
}

async function mockUpdaterDownload(channel: unknown): Promise<void> {
  const id = (channel as { id?: number } | undefined)?.id;
  let index = 0;
  const send = (message: unknown) => {
    const cb = typeof id === "number" ? callbacks.get(id) : undefined;
    cb?.fn({ index: index++, message } as unknown as never);
  };
  const total = 48_000_000;
  const chunk = total / 20;
  send({ event: "Started", data: { contentLength: total } });
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (updateMockScenario === "fail" && i === 12) {
      throw "Download request failed with status: 404 Not Found";
    }
    send({ event: "Progress", data: { chunkLength: chunk } });
  }
  send({ event: "Finished" });
}

function routeUpdater(cmd: string, args: Args): unknown {
  if (!updateMockScenario) return null;
  if (cmd === "plugin:updater|check") {
    return {
      rid: 1,
      currentVersion: "0.23.1",
      version: "0.24.0",
      date: null,
      body: "Mock release",
      rawJson: {},
    };
  }
  if (cmd === "plugin:updater|download_and_install") {
    return mockUpdaterDownload(args.onEvent);
  }
  return null;
}

function routePlugin(cmd: string, args: Args): unknown {
  // Event system — the backbone of listen()/emit()/once().
  if (cmd === "plugin:event|listen") {
    return registerListener(args.event as string, args.handler as number);
  }
  if (cmd === "plugin:event|unlisten") {
    unregisterListener(args.event as string, args.eventId as number);
    return undefined;
  }
  if (cmd === "plugin:event|emit" || cmd === "plugin:event|emit_to") {
    emitEvent(args.event as string, args.payload);
    return undefined;
  }

  // Opener — surface a toast instead of throwing/navigating away.
  if (cmd === "plugin:opener|open_url" || cmd === "plugin:opener|open_path") {
    void showOpenerToast(args.url ?? args.path);
    return undefined;
  }
  if (cmd.startsWith("plugin:opener|")) {
    console.log(`[dev mock] ${cmd}`, args);
    return undefined;
  }

  // Window controls — no-op so WindowControls / drag regions don't crash.
  if (cmd.startsWith("plugin:window|") || cmd.startsWith("plugin:webview")) {
    if (cmd.endsWith("|scale_factor")) return 1;
    if (cmd.endsWith("|theme")) return "dark";
    // is_maximized / is_minimized / is_fullscreen / is_focused / … → false
    if (/\|is_/.test(cmd)) return false;
    return undefined;
  }

  // App metadata.
  if (cmd === "plugin:app|version") return "0.0.0-dev-mock";
  if (cmd === "plugin:app|name") return "Codemux";
  if (cmd === "plugin:app|tauri_version") return "2.10.1";
  if (cmd === "plugin:app|identifier") return "dev.codemux.mock";
  if (cmd.startsWith("plugin:app|")) return undefined;

  // Path resolution — a fixed fake tree, enough for "Show log file".
  if (cmd === "plugin:path|resolve_directory") {
    return "/home/mock/.local/share/dev.codemux.mock/logs";
  }
  if (cmd === "plugin:path|join") return (args.paths as string[]).join("/");

  // Process control — log the intent, do nothing.
  if (cmd.startsWith("plugin:process|")) {
    console.log(`[dev mock] ${cmd} (no-op in browser)`);
    return undefined;
  }

  // Updater — "no update available" unless `?updateMock=` picks a scenario.
  if (cmd.startsWith("plugin:updater|")) return routeUpdater(cmd, args);

  // Dialogs — cancelled (null) so file pickers resolve cleanly.
  if (cmd.startsWith("plugin:dialog|")) return null;

  // Resource cleanup, misc plugins.
  if (cmd.startsWith("plugin:")) {
    console.warn(`[dev mock] unhandled plugin command: ${cmd}`);
    return undefined;
  }

  return MISS;
}

// ── Default fallback ────────────────────────────────────────────────

const warnedCommands = new Set<string>();

/** Shape-safe default for any command without an explicit handler.
 *  `list_*` returns `[]` so `.map()` call sites survive; everything
 *  else returns `null`. Warns once per command so gaps surface during
 *  UI iteration without spamming the console. */
function defaultResult(cmd: string): unknown {
  if (!warnedCommands.has(cmd)) {
    warnedCommands.add(cmd);
    console.warn(`[dev mock] no handler for "${cmd}" — returning default`);
  }
  return cmd.startsWith("list_") ? [] : null;
}

// ── The internals contract ──────────────────────────────────────────

const REMOTE_REFUSED_DELEGATION_COMMANDS = new Set([
  "delegation_host_info",
  "delegation_grants",
  "delegation_authorize",
  "delegation_revoke",
  "delegate_task",
  "delegation_list",
  "delegation_read",
  "delegation_cancel",
  "delegation_respond",
  "delegation_deliver",
]);

async function invoke(
  cmd: string,
  args: Args | Uint8Array | ArrayBuffer = {},
  options?: unknown,
): Promise<unknown> {
  if (PROVIDER_RUNTIME_COMMANDS.has(cmd)) providerRuntimeCommandCount += 1;
  // Raw-body invoke: `agent_chat_stage_image` sends the image bytes as
  // the payload (not an args object), with the MIME on an `x-media-type`
  // header. Stash the bytes under a fake absolute staging path and return
  // it — the turn later references the path via `send_turn.images`.
  if (args instanceof Uint8Array || args instanceof ArrayBuffer) {
    if (cmd === "agent_chat_stage_image") {
      const headers = (
        options as { headers?: Record<string, string> } | undefined
      )?.headers;
      return mockStageImage(new Uint8Array(args), headers?.["x-media-type"] ?? "image/png");
    }
    return defaultResult(cmd);
  }

  // Mirror the web-remote bridge, which refuses delegation before dispatch
  // (`web_remote/dispatch.rs`). Set `window.__CODEMUX_REMOTE__ = true` to see it.
  if (
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ &&
    REMOTE_REFUSED_DELEGATION_COMMANDS.has(cmd)
  )
    throw "REMOTE_UNSUPPORTED: delegation requires the desktop app";

  const handler = handlers[cmd];
  if (handler) return handler(args);

  const viaPlugin = routePlugin(cmd, args);
  if (viaPlugin !== MISS) return viaPlugin;

  return defaultResult(cmd);
}

interface TauriInternals {
  invoke: (
    cmd: string,
    args?: Args | Uint8Array | ArrayBuffer,
    options?: unknown,
  ) => Promise<unknown>;
  transformCallback: (cb: RawCallback, once?: boolean) => number;
  unregisterCallback: (id: number) => void;
  convertFileSrc: (filePath: string, protocol?: string) => string;
  metadata: {
    currentWindow: { label: string };
    currentWebview: { label: string; windowLabel: string };
  };
}

const internals: TauriInternals = {
  invoke,
  transformCallback,
  unregisterCallback: (id) => callbacks.delete(id),
  // The webview can't load file:// directly; in the browser we just pass
  // the path through. Mock images may 404, but nothing crashes.
  convertFileSrc: (filePath) => filePath,
  metadata: {
    currentWindow: { label: "main" },
    currentWebview: { label: "main", windowLabel: "main" },
  },
};

// `globalThis.isTauri` is read by `@tauri-apps/api`'s `isTauri()`. We
// deliberately DON'T set it — some app code uses it to distinguish real
// runtime from web, and the mock should read as "not the real thing".

(
  window as unknown as { __TAURI_INTERNALS__: TauriInternals }
).__TAURI_INTERNALS__ = internals;

// Native page-load completion supplies this epoch before plugin MCP IPC.
Object.assign(window, { __CODEMUX_PLUGIN_PAGE_EPOCH__: 0 });

(
  window as unknown as {
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener: (event: string, eventId: number) => void;
    };
  }
).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener };

// Release-gate visibility for the in-app browser harness. Counts only; no
// workspace, pane, path, or transcript identifiers leave the mock.
(
  window as unknown as {
    __codemuxStressStats: () => {
      active: boolean;
      emitted: number;
      configuredPerSec: number;
      providerRuntimeCommands: number;
    };
  }
).__codemuxStressStats = () => ({
  active: stressDeltaTimer !== null,
  emitted: stressDeltaCount,
  configuredPerSec: getStressFixture()?.deltasPerSec ?? 0,
  providerRuntimeCommands: providerRuntimeCommandCount,
});

// Dev affordances for agent notifications.
//
// `__codemuxMockNotify` fires a backend-style global `notification` event to
// exercise the web-remote bridge (`useWebNotifications`). Enable the remote
// flag first so the hook is live; the toast's Open button goes to the pane:
//   window.__CODEMUX_REMOTE__ = true
//   __codemuxMockNotify("Agent finished — agent-chat-demo", undefined, "ws-codemux-chat")
//
// `__codemuxMockNotificationClick` stands in for clicking a native desktop
// notification (`useNotificationActivate`):
//   __codemuxMockNotificationClick("ws-codemux-chat")
function firstPaneOf(workspaceId: string): string {
  const workspace = findWorkspace(workspaceId);
  const surface = workspace?.surfaces.find((s) => s.surface_id === workspace.active_surface_id)
    ?? workspace?.surfaces[0];
  return surface ? leafPaneIds(surface.root)[0] ?? "" : "";
}

(
  window as unknown as {
    __codemuxMockNotify: (
      title: string,
      body?: string,
      workspaceId?: string,
      paneId?: string,
    ) => void;
  }
).__codemuxMockNotify = (
  title,
  body = "Codemux is waiting for your review.",
  workspaceId = "ws-codemux-chat",
  paneId = firstPaneOf(workspaceId),
) => {
  emitEvent("notification", {
    title,
    body,
    workspace_title: findWorkspace(workspaceId)?.title ?? "Demo",
    workspace_id: workspaceId,
    pane_id: paneId,
  });
};

(
  window as unknown as {
    __codemuxMockNotificationClick: (workspaceId?: string, paneId?: string) => void;
  }
).__codemuxMockNotificationClick = (
  workspaceId = "ws-codemux-chat",
  paneId = firstPaneOf(workspaceId),
) => {
  emitEvent("notification-activate", { workspace_id: workspaceId, pane_id: paneId });
};

// Dev affordance: rewrite a PR's branch under you.
//
// Flips the head sha and swaps in that PR's `afterForcePush` diff, which
// is the whole force-push story the Code tab has to survive: the 2.5s
// detail poll notices the new sha, refetches the diff, and re-anchors
// every pending note against it. Deterministic — the same call always
// produces the same rewritten diff — and reversible, so the flow can be
// walked more than once without a reload.
//
//   __codemuxMockForcePush()      // PR 172, the seeded review PR
//   __codemuxMockForcePush(172, false)   // put it back
(
  window as unknown as {
    __codemuxMockForcePush: (prNumber?: number, rewritten?: boolean) => string;
  }
).__codemuxMockForcePush = (prNumber = 172, rewritten = true) => {
  const pr = mutablePr(prNumber);
  if (!pr) return `no mock PR #${prNumber}`;
  if (rewritten) forcePushedPrs.add(prNumber);
  else forcePushedPrs.delete(prNumber);
  pr.head_ref_oid = rewritten
    ? `forcepush${prNumber}aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`.slice(0, 40)
    : `mock${prNumber}headsha0000000000000000000`.slice(0, 40);
  pr.updated_at = new Date().toISOString();
  emitAppState();
  return `#${prNumber} head is now ${pr.head_ref_oid}`;
};

// Dev affordances: fire each of the two pull-request toasts on demand.
//
// Both toasts are raised by a *transition* between consecutive polls, so
// neither can be reached by seeding a state — a pull request that is
// already red at load has not just turned red, and correctly says
// nothing. These flip the overview fixture and kick the shared query, so
// the very next poll sees a change that did not exist a moment ago.
//
//   __codemuxMockReviewRequest()   // #482 starts waiting on you
//   __codemuxMockCiFail()          // #285 goes red on rust (ubuntu-latest)
//   __codemuxMockCiFail(285, false)  // back to green, so it can fire again
function kickPrOverview(): void {
  (
    window as unknown as {
      __codemuxQueryClient?: {
        invalidateQueries: (filters: { predicate: (q: { queryKey: unknown[] }) => boolean }) => void;
      };
    }
  ).__codemuxQueryClient?.invalidateQueries({
    predicate: (q) => q.queryKey[0] === "prs",
  });
}

(
  window as unknown as {
    __codemuxMockReviewRequest: (prNumber?: number, requested?: boolean) => string;
  }
).__codemuxMockReviewRequest = (prNumber = 482, requested = true) => {
  if (!mutablePrs[prNumber]) return `no mock PR #${prNumber}`;
  reviewRequestOverrides[prNumber] = requested ? [MOCK_PR_VIEWER] : [];
  kickPrOverview();
  return requested
    ? `#${prNumber} is now waiting on ${MOCK_PR_VIEWER}`
    : `#${prNumber} no longer needs your review`;
};

(
  window as unknown as {
    __codemuxMockCiFail: (prNumber?: number, failing?: boolean) => string;
  }
).__codemuxMockCiFail = (prNumber = 285, failing = true) => {
  const pr = mutablePrs[prNumber];
  if (!pr) return `no mock PR #${prNumber}`;
  if (failing) {
    checksRollupOverrides[prNumber] = "failing";
    // The toast's second line and the [Fix] handoff both name a check,
    // so the per-check list has to agree with the rollup.
    checksDetailOverrides[prNumber] = [
      ...(MOCK_PR_CHECKS[prNumber] ?? []),
      {
        name: "rust (ubuntu-latest)",
        status: "COMPLETED",
        conclusion: "fail",
        elapsed_time: "2m 14s",
        detail_url: `https://github.com/example/codemux/actions/runs/9${prNumber}`,
        started_at: new Date(Date.now() - 134_000).toISOString(),
        completed_at: new Date().toISOString(),
      },
    ];
  } else {
    delete checksRollupOverrides[prNumber];
    delete checksDetailOverrides[prNumber];
  }
  kickPrOverview();
  return failing
    ? `#${prNumber} is now failing on rust (ubuntu-latest)`
    : `#${prNumber} is green again`;
};

// Dev affordance: the two thread switches.
//
//   __codemuxMockThreadReplyFail(true)   // every reply is refused
//   __codemuxMockThreadReplyFail(false)  // back to normal
//
// The first one is how you see binding rule 4 hold: type a reply, send
// it, and the words are still in the box with the reason beside them and
// Retry sending exactly what failed.
(
  window as unknown as {
    __codemuxMockThreadReplyFail: (failing?: boolean) => string;
  }
).__codemuxMockThreadReplyFail = (failing = true) => {
  mockThreadReplyFails = failing;
  return failing
    ? "thread replies will now be refused by the host"
    : "thread replies succeed again";
};

// How long a reply takes, for looking at the in-flight state.
//
//   __codemuxMockThreadReplyDelay(5000)
(
  window as unknown as {
    __codemuxMockThreadReplyDelay: (ms?: number) => string;
  }
).__codemuxMockThreadReplyDelay = (ms = 400) => {
  mockThreadReplyDelayMs = ms;
  return `thread replies now take ${ms}ms`;
};

// Withdraw the two thread operations from every host's declaration, so
// the read-only thread list can be looked at. Switch workspaces (or wait
// out the 60s provider-auth cache) for the declaration to be re-read.
//
//   __codemuxMockThreadOpsOff()       // no composer, no Resolve button
//   __codemuxMockThreadOpsOff(false)  // declared again
(
  window as unknown as {
    __codemuxMockThreadOpsOff: (off?: boolean) => string;
  }
).__codemuxMockThreadOpsOff = (off = true) => {
  mockThreadOpsDeclared = !off;
  if (off) localStorage.setItem(THREAD_OPS_OFF_KEY, "1");
  else localStorage.removeItem(THREAD_OPS_OFF_KEY);
  return off
    ? "thread reply/resolve undeclared — reload to see the read-only list"
    : "thread reply/resolve declared again — reload to pick it up";
};

// Dev affordance: read back what the agent-handoff buttons actually sent.
//   window.__codemuxAgentHandoffs.at(-1).prompt
(
  window as unknown as { __codemuxAgentHandoffs: typeof agentHandoffs }
).__codemuxAgentHandoffs = agentHandoffs;

// ── The performance pack's three switches ─────────────────────────────

// Dev affordance: throw away the carried paint.
//
// The snapshot's whole point is that it makes the *second* launch fast,
// which makes the first one hard to see. Clear it and reload to watch
// the cold path; reload again to watch the carried one.
//
//   __codemuxClearPrSnapshot()
(
  window as unknown as { __codemuxClearPrSnapshot: () => string }
).__codemuxClearPrSnapshot = () => {
  clearPrOverviewSnapshot();
  return "pull-request snapshot cleared — reload for a cold paint";
};

// Dev affordance: take the host away, and watch the rows stay.
//
//   __codemuxMockPrOutage()              // everything fails
//   __codemuxMockPrOutage(true, "stats")  // only the slow half fails
//   __codemuxMockPrOutage(true, "budget") // the host refuses: budget spent
//   __codemuxMockPrOutage(false)         // back to normal
(
  window as unknown as {
    __codemuxMockPrOutage: (down?: boolean, which?: "all" | "stats" | "budget") => string;
  }
).__codemuxMockPrOutage = (down = true, which = "all") => {
  prBudgetSpent = down && which === "budget";
  prStatsOutage = down && which !== "budget";
  prOverviewOutage = down && which === "all";
  kickPrOverview();
  if (!down) return "pull-request host reachable again";
  if (which === "budget") {
    return "the host now refuses for spending — the page stops polling and says until when";
  }
  return which === "stats"
    ? "the stats half now fails — rows keep the checks they had"
    : "every root now fails — the list keeps its rows and says how old they are";
};

// Dev affordances: change how slow each half is.
//   __codemuxMockPrStatsDelay(3000)
//   __codemuxMockPrListDelay(3000)
(
  window as unknown as { __codemuxMockPrStatsDelay: (ms: number) => string }
).__codemuxMockPrStatsDelay = (ms) => {
  PR_STATS_DELAY_MS = Math.max(0, ms);
  localStorage.setItem("codemux:dev:pr-stats-delay", String(PR_STATS_DELAY_MS));
  return `stats now take ${PR_STATS_DELAY_MS}ms (across reloads)`;
};
(
  window as unknown as { __codemuxMockPrListDelay: (ms: number) => string }
).__codemuxMockPrListDelay = (ms) => {
  PR_LIST_DELAY_MS = Math.max(0, ms);
  localStorage.setItem("codemux:dev:pr-list-delay", String(PR_LIST_DELAY_MS));
  return `the listing now takes ${PR_LIST_DELAY_MS}ms (across reloads)`;
};

// Dev affordances for the review gate. Both survive a reload; set them,
// reload, then open the Review tab.
//
//   __codemuxMockNoRemote()        // personal-site has no remote
//   __codemuxMockSignedOut()       // gh/glab report signed out
//   __codemuxMockSignedOut(false)  // signed back in; the open pane notices
(
  window as unknown as { __codemuxMockNoRemote: (on?: boolean) => string }
).__codemuxMockNoRemote = (on = true) => {
  mockNoRemote = on;
  storeFlag("no-remote", on);
  kickPrOverview();
  return on
    ? "personal-site now has no remote (across reloads)"
    : "personal-site has its remote back";
};
(
  window as unknown as { __codemuxMockSignedOut: (on?: boolean) => string }
).__codemuxMockSignedOut = (on = true) => {
  mockSignedOut = on;
  storeFlag("signed-out", on);
  return on
    ? "host CLIs now report signed out (across reloads)"
    : "host CLIs signed in again — an open Review pane picks it up";
};

// Dev affordance for the pull-request watch UI. The mock has no sweep, so
// this stands in for one: patch the chat's watch and emit the change.
//
//   __codemuxMockPrWatch({ attempts: 1, last_wake_summary: "1 check failed" })
//   __codemuxMockPrWatch({ status: "exhausted", attempts: 3,
//     stop_reason: "Still failing after 3 automatic fix attempts" })
(
  window as unknown as {
    __codemuxMockPrWatch: (patch: Partial<PrWatchStatus>, threadId?: string) => string;
  }
).__codemuxMockPrWatch = (patch, threadId = MOCK_CHAT_THREAD_ID) => {
  const current = prWatches.get(threadId);
  if (!current) return "start a watch first (Workspace details → Watch CI & reviews)";
  const watch = { ...current, ...patch, updated_at_ms: Date.now() };
  prWatches.set(threadId, watch);
  emitEvent("pr-watch-changed", { thread_id: threadId, watch });
  return `watch is now ${watch.status}`;
};

export {};
