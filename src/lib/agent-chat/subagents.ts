import { orchestrationSummary } from "./codemux-tool-presentation";
import { isDelegationResultsMessage } from "@/lib/agent-chat/message-provenance";
import type { SubagentSnapshot, SubagentStatus } from "@/tauri/events";

import {
  formatDelegationElapsed,
  isDelegatedRow,
} from "./delegation";
import { toolPresentation } from "./native-tool-call";
import type {
  ChatViewItem,
  SubagentRunItem,
  SubagentView,
  SubagentViewStatus,
  ToolCallItem,
} from "./types";

/**
 * Pure subagent view helpers, shared by the reducer, the orchestration
 * card, the drill-in, and the pane header. Kept side-effect-free so the
 * snapshot merge, status precedence, and the derived elapsed / tool-count
 * / activity fallbacks can be unit-tested directly.
 */

/** Rank used to keep `status` monotonic across dribbled snapshots: a
 *  provider that re-emits the default `pending` must never regress a row
 *  that is already running or finished. */
const STATUS_RANK: Record<SubagentViewStatus, number> = {
  pending: 0,
  running: 1,
  completed: 2,
  failed: 2,
  stopped: 2,
  // View-only forced-settle state — terminal rank so a stray `running`
  // snapshot can't quietly regress it via `mergeStatus`; the revive rule
  // in `mergeSnapshot` is the ONLY path back to `running`.
  interrupted: 2,
};

/** Merge an incoming wire `status` without regressing. A `pending`
 *  update (the serde default) never overwrites a more-advanced state;
 *  anything else (running / terminal) wins. `current` may be the
 *  view-only `interrupted`; the incoming wire status is never that.
 *
 *  Defensive: a missing/unknown incoming status (the wire type says
 *  `status` is required, but replayed dev fixtures and hand-built
 *  payloads can omit it — Rust serde-defaults it to `pending`) is
 *  treated as `pending`, i.e. a no-op. Without this, an `undefined`
 *  status would leak into the view and crash `statusTone` at render. */
export function mergeStatus(
  current: SubagentViewStatus,
  incoming: SubagentStatus,
): SubagentViewStatus {
  if (incoming === "pending" || STATUS_RANK[incoming] == null) return current;
  if (STATUS_RANK[incoming] < STATUS_RANK[current]) return current;
  return incoming;
}

/** Deterministic small hash → tone index (design tone cycle). */
export function toneIndexForId(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) {
    h = (h * 31 + id.charCodeAt(i)) | 0;
  }
  return Math.abs(h) % 5;
}

/** Fresh view for a newly-seen subagent id (pre-snapshot stub). */
export function newSubagentView(id: string, startedAt: number): SubagentView {
  return {
    id,
    status: "pending",
    items: [],
    startedAt,
    toneIndex: toneIndexForId(id),
  };
}

/** Merge a wire snapshot into a view: non-null fields win, status stays
 *  monotonic. Snake_case wire names → camelCase view names. */
export function mergeSnapshot(
  view: SubagentView,
  snap: SubagentSnapshot,
  now?: number,
): SubagentView {
  const next: SubagentView = { ...view };
  const status = snap.metadata_only ? "pending" : snap.status;
  // Revive rule: a real `running` snapshot un-settles a row that was
  // inferred to have finished (interrupted, or any assumed status —
  // e.g. a Claude background task re-emitting `running` via task_progress
  // after its spawn tool_result was derived as settled).
  if (
    status === "running" &&
    (view.status === "interrupted" || view.statusAssumed)
  ) {
    next.status = "running";
    next.statusAssumed = false;
  } else {
    next.status = mergeStatus(view.status, status);
    // A REAL terminal snapshot (completed/failed/stopped) that wins by
    // rank clears a previously-assumed flag — the settlement is now
    // authoritative. Guarded on `view.statusAssumed` so a normal (never
    // assumed) view's shape stays byte-identical (no stray `false` key).
    if (
      view.statusAssumed &&
      next.status === status &&
      status !== "pending"
    ) {
      next.statusAssumed = false;
    }
  }
  // Sticky once set: a provider that only flags the first task event for a
  // background job must not have a later unflagged snapshot promote it
  // back to "real subagent" (the same additive-merge rule as every other
  // field — a snapshot never clobbers a known value with an absent one).
  if (snap.background_task) next.backgroundTask = true;
  if (snap.task_id != null) next.taskId = snap.task_id;
  if (snap.parent_item_id != null) next.parentItemId = snap.parent_item_id;
  if (snap.parent_subagent_id != null) next.parentSubagentId = snap.parent_subagent_id;
  if (snap.name != null) next.name = snap.name;
  if (snap.agent_type != null) next.agentType = snap.agent_type;
  if (snap.description != null) next.description = snap.description;
  // Sticky like every other merged field: `task_progress` ticks carry no
  // `task_kind`, so a null must never un-classify a known watch loop.
  if (snap.task_kind != null) next.taskKind = snap.task_kind;
  if (snap.model != null) next.model = snap.model;
  if (snap.effort != null) next.effort = snap.effort;
  if (snap.activity != null) next.activity = snap.activity;
  if (snap.result_text != null) next.resultText = snap.result_text;
  if (snap.tool_use_count != null) next.toolUseCount = snap.tool_use_count;
  if (snap.total_tokens != null) next.totalTokens = snap.total_tokens;
  if (snap.cost_usd != null) next.costUsd = snap.cost_usd;
  if (snap.duration_ms != null) next.durationMs = snap.duration_ms;
  return stampSettle(view, next, now);
}

/**
 * Keep `finishedAt` in step with a status change: stamp it the moment a
 * row leaves the running set (only when a clock was supplied), and clear
 * it when a revive puts the row back to `running`. Untouched otherwise so
 * an unchanged view keeps its exact shape.
 */
function stampSettle(
  prev: SubagentView,
  next: SubagentView,
  now: number | undefined,
): SubagentView {
  const wasRunning = isRunning(prev);
  const running = isRunning(next);
  if (wasRunning && !running && now != null && next.finishedAt == null) {
    next.finishedAt = now;
  } else if (!wasRunning && running && next.finishedAt != null) {
    delete next.finishedAt;
  }
  return next;
}

export function isRunning(view: SubagentView): boolean {
  return view.status === "running" || view.status === "pending";
}

export function isDone(view: SubagentView): boolean {
  return (
    view.status === "completed" ||
    view.status === "failed" ||
    view.status === "stopped" ||
    view.status === "interrupted"
  );
}

/** Tool-count: provider usage when present, else count of child tool
 *  calls in the sub-transcript (the fallback Synara never built). */
export function subagentToolCount(view: SubagentView): number {
  if (view.toolUseCount != null) return view.toolUseCount;
  return view.items.filter((i) => i.kind === "tool_call").length;
}

/** Elapsed ms: provider duration when present, else derived from the
 *  first-seen timestamp against the supplied clock. */
export function subagentElapsedMs(
  view: SubagentView,
  now: number,
): number | null {
  if (view.durationMs != null) return view.durationMs;
  if (view.startedAt == null) return null;
  if (isRunning(view)) return Math.max(0, now - view.startedAt);
  // Settled: freeze at the settle stamp. A settled row with no stamp gets
  // no elapsed at all rather than a readout that keeps growing from its
  // start time forever (the "18295m" tombstones). A delegated task's only
  // honest figure is the backend's duration: one that ended without it
  // (Codemux closed mid-task) would otherwise count the closed hours.
  if (view.finishedAt != null && !isDelegatedRow(view)) {
    return Math.max(0, view.finishedAt - view.startedAt);
  }
  return null;
}

/** Longest elapsed among delegated rows ("2m 14s", see
 *  `formatDelegationElapsed`), "" when none has one. A group of parallel
 *  tasks took as long as its longest. */
export function delegationElapsedLabel(
  views: ReadonlyArray<SubagentView | null>,
  now: number,
): string {
  let longest: number | null = null;
  for (const view of views) {
    const ms = view ? subagentElapsedMs(view, now) : null;
    if (ms != null) longest = Math.max(longest ?? 0, ms);
  }
  return longest == null ? "" : formatDelegationElapsed(longest);
}

/** "2m 41s" style compact duration. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}m ${s.toString().padStart(2, "0")}s`;
}

/** A row's elapsed readout ("2m 41s"), empty when nothing is derivable so
 *  no number is fabricated. */
export function subagentElapsedLabel(view: SubagentView, now: number): string {
  const ms = subagentElapsedMs(view, now);
  return ms == null ? "" : formatElapsed(ms);
}

/** Mono meta line: "2m 41s · 28 tools". Omits a segment it can't derive. */
export function subagentMetaLine(view: SubagentView, now: number): string {
  const parts: string[] = [];
  const elapsed = subagentElapsedMs(view, now);
  if (elapsed != null) parts.push(formatElapsed(elapsed));
  const tools = subagentToolCount(view);
  parts.push(`${tools} ${tools === 1 ? "tool" : "tools"}`);
  return parts.join(" · ");
}

/** Whole-group rollup for one spawn group's settled one-line summary.
 *
 *  Every field is nullable on purpose: the settled line prints what the app
 *  actually knows and omits the rest rather than fabricating a number.
 *
 *  - `elapsedMs` is the **longest** row, not the sum. Subagents in a group
 *    run in parallel, so summing them would report several minutes of
 *    wall-clock for a run the user watched take one.
 *  - `totalTokens` is null unless at least one provider reported usage;
 *    summing a partial set would silently under-report.
 *  - `toolCount` always resolves (provider count, else counted child tool
 *    calls), so it is a plain number. */
export interface SubagentGroupRollup {
  doneCount: number;
  activeCount: number;
  elapsedMs: number | null;
  totalTokens: number | null;
  toolCount: number;
}

export function subagentGroupRollup(
  views: readonly SubagentView[],
  now: number,
): SubagentGroupRollup {
  let doneCount = 0;
  let activeCount = 0;
  let elapsedMs: number | null = null;
  let totalTokens: number | null = null;
  let toolCount = 0;

  for (const view of views) {
    if (isRunning(view)) activeCount += 1;
    if (isDone(view)) doneCount += 1;
    const elapsed = subagentElapsedMs(view, now);
    if (elapsed != null) elapsedMs = Math.max(elapsedMs ?? 0, elapsed);
    if (view.totalTokens != null) {
      totalTokens = (totalTokens ?? 0) + view.totalTokens;
    }
    toolCount += subagentToolCount(view);
  }

  return { doneCount, activeCount, elapsedMs, totalTokens, toolCount };
}

const VERB_BY_TOOL: Record<string, string> = {
  Read: "read",
  Write: "write",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Bash: "run",
  Glob: "glob",
  Grep: "grep",
  WebFetch: "fetch",
  WebSearch: "search",
  TodoWrite: "todo",
};

function firstString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === "string" && v.length > 0) return v;
  }
  return null;
}

/** Describe a child tool call as `verb target · meta` parts for the
 *  activity line and the inline peek rows. */
export function describeToolCall(item: ToolCallItem): {
  verb: string;
  target: string;
  meta: string;
} {
  const orchestration = orchestrationSummary(item);
  if (orchestration) return { ...orchestration, meta: item.status === "error" ? "error" : "" };
  const presented = toolPresentation(item);
  const verb = VERB_BY_TOOL[presented.name] ?? presented.name.toLowerCase();
  const input = (presented.input ?? {}) as Record<string, unknown>;
  const target =
    firstString(
      input.file_path,
      input.command,
      input.pattern,
      input.path,
      input.url,
      input.query,
    ) ?? "";

  let meta = "";
  const oldStr = input.old_string;
  const newStr = input.new_string;
  if (typeof oldStr === "string" && typeof newStr === "string") {
    const removed = oldStr.length ? oldStr.split("\n").length : 0;
    const added = newStr.length ? newStr.split("\n").length : 0;
    meta = `+${added} −${removed}`;
  } else if (item.status === "running") {
    meta = "running";
  } else if (item.status === "error") {
    meta = "error";
  } else if (item.status === "done") {
    meta = "ok";
  }
  return { verb, target, meta };
}

/** Latest child tool call (for the derived activity line + the peek). */
export function latestToolCall(view: SubagentView): ToolCallItem | null {
  for (let i = view.items.length - 1; i >= 0; i--) {
    const item = view.items[i];
    if (item.kind === "tool_call") return item;
  }
  return null;
}

/** Up-to-N most recent child tool calls (newest last), for the peek. */
export function recentToolCalls(view: SubagentView, n: number): ToolCallItem[] {
  const out: ToolCallItem[] = [];
  for (let i = view.items.length - 1; i >= 0 && out.length < n; i--) {
    const item = view.items[i];
    if (item.kind === "tool_call") out.push(item);
  }
  return out.reverse();
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim().length > 0);
  return (line ?? text).trim();
}

/** Activity-line precedence (locked decision 6): provider summary →
 *  latest child tool call as `verb target` → status text. Done rows show
 *  the result first line or "Done". */
export function subagentActivityLine(view: SubagentView): string {
  if (isRunning(view)) {
    if (view.activity) return view.activity;
    const tool = latestToolCall(view);
    if (tool) {
      const { verb, target } = describeToolCall(tool);
      return target ? `${verb} ${target}` : verb;
    }
    return "Working…";
  }
  if (view.resultText) return firstLine(view.resultText);
  if (view.activity) return view.activity;
  switch (view.status) {
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
    case "interrupted":
      return "Interrupted";
    default:
      return "Pending";
  }
}

/**
 * The row's latest output, for the inline expansion under a rail row.
 *
 * Unlike {@link subagentActivityLine} — a single ellipsized line for the
 * collapsed row — this keeps the provider's full multi-line result so the
 * expansion can render it `pre-wrap`. Precedence mirrors the activity line
 * (result → provider summary → latest tool call) and returns `null` rather
 * than a placeholder, so the caller decides how to say "nothing yet".
 */
export function subagentLatestOutput(view: SubagentView): string | null {
  const result = view.resultText?.trim();
  if (result) return result;
  const activity = view.activity?.trim();
  if (activity) return activity;
  const tool = latestToolCall(view);
  if (tool) {
    const { verb, target, meta } = describeToolCall(tool);
    return [target ? `${verb} ${target}` : verb, meta]
      .filter((part) => part.length > 0)
      .join(" · ");
  }
  return null;
}

/** Status label for the breadcrumb / banner. */
export function subagentStatusLabel(view: SubagentView): string {
  switch (view.status) {
    case "running":
      return "Running";
    case "pending":
      return "Starting";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
    case "interrupted":
      return "Interrupted";
  }
}

/** Design-token classes keyed off status: running = status-working
 *  (amber), completed = status-open (green), failed = status-attention
 *  (red), stopped / pending = muted. No hardcoded colours. */
export interface SubagentToneClasses {
  text: string;
  chipBg: string;
  softBg: string;
  border: string;
}

export function statusTone(status: SubagentViewStatus): SubagentToneClasses {
  switch (status) {
    case "running":
    case "pending":
      return {
        text: "text-status-working",
        chipBg: "bg-status-working/15 text-status-working",
        softBg: "bg-status-working/[0.08]",
        border: "border-status-working/25",
      };
    case "interrupted":
      // Muted amber — settled-but-unresolved (forced stop / left mid-run).
      // Same hue as running (status-working) but dimmed, so it reads as
      // "was working, now halted" rather than success/failure.
      return {
        text: "text-status-working",
        chipBg: "bg-status-working/10 text-status-working",
        softBg: "bg-status-working/[0.05]",
        border: "border-status-working/20",
      };
    case "completed":
      return {
        text: "text-status-open",
        chipBg: "bg-status-open/15 text-status-open",
        softBg: "bg-status-open/[0.08]",
        border: "border-status-open/25",
      };
    case "failed":
      return {
        text: "text-status-attention",
        chipBg: "bg-status-attention/15 text-status-attention",
        softBg: "bg-status-attention/[0.08]",
        border: "border-status-attention/25",
      };
    case "stopped":
      return {
        text: "text-muted-foreground",
        chipBg: "bg-surface-3 text-muted-foreground",
        softBg: "bg-surface-1",
        border: "border-border",
      };
  }
}

// ── Whole-thread lookups (used by the pane header + drill-in) ──

/** Every subagent run card in a transcript. */
export function subagentRunItems(messages: ChatViewItem[]): SubagentRunItem[] {
  return messages.filter(
    (m): m is SubagentRunItem => m.kind === "subagent_run",
  );
}

/**
 * Whether a subagent row should read as **live activity** right now.
 *
 * Running/pending is necessary but not sufficient, for three independent
 * reasons:
 *
 * - A **watch loop** (`taskKind === "monitor"`) is never agent work at
 *   all, streaming or not. Counting it would inflate "N subagents
 *   running" and keep the amber progress bar up for a thread whose only
 *   remaining activity is a CI poll — the exact thing the calm
 *   `monitoring` status exists to replace. The task still keeps its
 *   transcript card, so the user can always see what is being watched.
 * - A provider **background task** (a background shell command) can
 *   legitimately outlive the turn and never report a terminal status, so
 *   once the thread stops streaming it is a job that happens to still be
 *   alive — not the agent working. Counting it would keep the docked
 *   activity bar and its spinner up forever after the run ended,
 *   including across a restart (the snapshots are persisted and
 *   hydrate-replayed).
 *
 * - A **cross-provider delegation** runs in its own chat tab and reports
 *   back between turns. The parent is not waiting on it, so it never
 *   counts as the parent's work ("Waiting on a background task", the
 *   subagent bar); the delegation occupant tracks it instead.
 *
 * The first two classifications are complementary and a row can carry
 * both: `taskKind` is precise but needs the SDK to report `task_type`,
 * while `backgroundTask` is derived from the launch registry and works
 * regardless. Either one alone is enough to drop the row from the bar.
 */
export function isLiveActivity(
  view: SubagentView,
  streaming: boolean,
): boolean {
  if (!isRunning(view)) return false;
  if (isMonitorTask(view) || isDelegatedRow(view)) return false;
  return streaming || !view.backgroundTask;
}

/** Count of currently-running subagents across the whole thread.
 *  `streaming` is the thread's
 *  live-run flag; see {@link isLiveActivity}. */
export function countRunningSubagents(
  messages: ChatViewItem[],
  streaming = true,
): number {
  let n = 0;
  for (const card of subagentRunItems(messages)) {
    for (const sub of card.subagents) {
      if (sub.status === "running" && isLiveActivity(sub, streaming)) n += 1;
    }
  }
  return n;
}

interface SubagentLocation {
  view: SubagentView;
  cardId: string;
}

const locationsByTranscript = new WeakMap<readonly ChatViewItem[], Map<string, SubagentLocation>>();

export function subagentLocations(messages: readonly ChatViewItem[]): ReadonlyMap<string, SubagentLocation> {
  const cached = locationsByTranscript.get(messages);
  if (cached) return cached;
  const locations = new Map<string, SubagentLocation>();
  for (const item of messages) {
    const views = item.kind === "subagent_run" ? item.subagents
      : item.kind === "workflow_run" ? item.phases.flatMap((phase) => phase.agents)
      : [];
    for (const view of views) {
      if (!locations.has(view.id)) locations.set(view.id, { view, cardId: item.id });
    }
  }
  locationsByTranscript.set(messages, locations);
  return locations;
}

export function subagentDepth(
  view: SubagentView,
  locations: ReadonlyMap<string, SubagentLocation>,
): number {
  const seen = new Set([view.id]);
  let parent = view.parentSubagentId;
  while (parent) {
    if (seen.has(parent)) return 0;
    const location = locations.get(parent);
    if (!location) break;
    seen.add(parent);
    parent = location.view.parentSubagentId;
  }
  return seen.size - 1;
}

export function findSubagentView(messages: readonly ChatViewItem[], id: string): SubagentView | null {
  return subagentLocations(messages).get(id)?.view ?? null;
}

/** 1-based ordinal of a subagent within its card (for the breadcrumb
 *  glyph). Returns 0 when not found. */
export function subagentOrdinal(messages: ChatViewItem[], id: string): number {
  for (const card of subagentRunItems(messages)) {
    const idx = card.subagents.findIndex((s) => s.id === id);
    if (idx >= 0) return idx + 1;
  }
  return 0;
}

/** One currently-running subagent, flattened out of its card, with enough
 *  context to render a composer-strip row and jump back to the card it came
 *  from. */
export interface RunningSubagentEntry {
  subagent: SubagentView;
  /** The `subagent_run` card id — the jump target (design "from
   *  <reply>"). */
  cardId: string;
  /** 1-based position of the card among the thread's `subagent_run`
   *  cards. */
  cardIndex: number;
  /** "task N" label for the expand-list row, or null when the thread has
   *  only one card (the design allows omitting "from" in that case —
   *  there is nothing to disambiguate). */
  fromLabel: string | null;
}

/** Whether a row is a background watch loop rather than delegated agent work.
 *  Absent `taskKind` (every provider but Claude, and Claude on an SDK that
 *  does not report task types) reads as agent work. */
export function isMonitorTask(view: SubagentView): boolean {
  return view.taskKind === "monitor";
}

/** Every currently-running subagent across every `subagent_run` card in
 *  the thread, no matter which reply spawned it (design "one bar for the
 *  whole thread"). Feeds the composer strip's subagent occupant: its
 *  `.length` is the running count, and each entry carries the "from"
 *  label + jump target for the opened list.
 *
 *  `streaming` is the thread's live-run flag, and watch loops never
 *  qualify at all — see {@link isLiveActivity} for both exclusions. */
export function runningSubagentEntries(
  messages: ChatViewItem[],
  streaming = true,
): RunningSubagentEntry[] {
  const cards = subagentRunItems(messages);
  const entries: RunningSubagentEntry[] = [];
  cards.forEach((card, cardIdx) => {
    for (const sub of card.subagents) {
      if (!isLiveActivity(sub, streaming)) continue;
      entries.push({
        subagent: sub,
        cardId: card.id,
        cardIndex: cardIdx + 1,
        fromLabel: cards.length > 1 ? `task ${cardIdx + 1}` : null,
      });
    }
  });
  return entries;
}

/** Every cross-provider delegation still in flight, in spawn order. The
 *  backend owns their settle, so nothing here infers one. */
export function runningDelegations(messages: ChatViewItem[]): SubagentView[] {
  // Re-derived on every pane render; most threads have nothing running.
  if (!hasRunningSubagents(messages)) return [];
  const out: SubagentView[] = [];
  for (const card of subagentRunItems(messages)) {
    for (const sub of card.subagents) {
      if (isDelegatedRow(sub) && isRunning(sub)) out.push(sub);
    }
  }
  return out;
}

// ── Transcript index ──
//
// The reducer treats `messages` as an immutable array: every change is a
// copy (`replaceItem` / append) and the previous array is dropped. That
// makes "does ANY row match X?" questions — is this tool_use_id already a
// tool_call, is any subagent still running, is there a workflow at all —
// a full scan per event, and a cold hydrate replays thousands of events,
// so those scans dominated the profile (issue: workspace-switch hiccup on
// 5k–11k row threads): `settleSubagentsForToolResult` mapped the whole
// transcript for each of ~2,600 tool_results, `findToolCallByUseId`
// walked it end-to-end for each NEW tool_use, `findWorkflow` for each
// tool_result on threads with no workflow.
//
// This index answers exactly those "nothing matches" questions in O(1).
// It is keyed by array IDENTITY in a WeakMap, so no state shape changes
// and hand-built arrays (tests, fixtures) are simply computed on first
// query. The index MOVES with the array: `replaceTranscriptItem` /
// `appendTranscriptItem` transfer the previous array's index to the new
// one and patch it for the one row that changed (counts, not booleans, so
// removal is exact). An array whose index was handed on is unindexed
// again — if it is ever queried again (a test applying two events to the
// same base state) it is recomputed from scratch, never read stale.
//
// Invariant: an indexed array is never mutated in place. Every producer
// in the reducer, hydrate, and store already copies; keep it that way.
//
// Lives here (not in reducer.ts) because `hydrate.ts` and the settle
// helpers below need it too and this is the shared leaf module.

export interface TranscriptIndex {
  /** Number of `workflow_run` rows. Zero means every workflow lookup /
   *  stop pass is a no-op. */
  workflowCount: number;
  /** Number of `permission_request` rows. Zero means a new tool_use has
   *  no prior request to link. */
  permissionRequestCount: number;
  /** `tool_call.tool_use_id` → number of rows carrying it. */
  toolUseIds: Map<string, number>;
  /** Match keys of every running/pending subagent (in cards AND workflow
   *  phases): the subagent `id` and, when set, its `parentItemId` — the
   *  two keys `settleSubagentsForToolResult` matches a tool_result on.
   *  Value is the number of running subagents contributing the key. */
  runningSubagentKeys: Map<string, number>;
}

const transcriptIndexes = new WeakMap<ChatViewItem[], TranscriptIndex>();

function bump(map: Map<string, number>, key: string, delta: number): void {
  const next = (map.get(key) ?? 0) + delta;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}

function indexSubagentView(
  index: TranscriptIndex,
  sub: SubagentView,
  delta: number,
): void {
  if (!isRunning(sub)) return;
  bump(index.runningSubagentKeys, sub.id, delta);
  if (sub.parentItemId != null) {
    bump(index.runningSubagentKeys, sub.parentItemId, delta);
  }
}

/** Add (`delta = 1`) or remove (`delta = -1`) one row's contribution. */
function indexItem(index: TranscriptIndex, item: ChatViewItem, delta: number): void {
  switch (item.kind) {
    case "tool_call":
      bump(index.toolUseIds, item.tool_use_id, delta);
      return;
    case "permission_request":
      index.permissionRequestCount += delta;
      return;
    case "subagent_run":
      for (const sub of item.subagents) indexSubagentView(index, sub, delta);
      return;
    case "workflow_run":
      index.workflowCount += delta;
      for (const phase of item.phases) {
        for (const sub of phase.agents) indexSubagentView(index, sub, delta);
      }
      return;
    default:
      return;
  }
}

function buildTranscriptIndex(messages: ChatViewItem[]): TranscriptIndex {
  const index: TranscriptIndex = {
    workflowCount: 0,
    permissionRequestCount: 0,
    toolUseIds: new Map(),
    runningSubagentKeys: new Map(),
  };
  for (const item of messages) indexItem(index, item, 1);
  return index;
}

/** The index for `messages`, computing (and caching) it on first use. */
export function transcriptIndex(messages: ChatViewItem[]): TranscriptIndex {
  let index = transcriptIndexes.get(messages);
  if (!index) {
    index = buildTranscriptIndex(messages);
    transcriptIndexes.set(messages, index);
  }
  return index;
}

/** Hand `from`'s index (if any) to `to`, applying the row changes that
 *  distinguish them. No-op when `from` was never indexed: `to` will be
 *  computed lazily if anyone asks. */
function moveTranscriptIndex(
  from: ChatViewItem[],
  to: ChatViewItem[],
  removed: readonly ChatViewItem[],
  added: readonly ChatViewItem[],
): void {
  const index = transcriptIndexes.get(from);
  if (!index) return;
  transcriptIndexes.delete(from);
  for (const item of removed) if (item) indexItem(index, item, -1);
  for (const item of added) indexItem(index, item, 1);
  transcriptIndexes.set(to, index);
}

/** Copy-on-write replace of one row, carrying the index along. The one
 *  array-producing primitive the reducer / hydrate use for in-place row
 *  updates, so the index stays exact through streaming merges, tool
 *  result attachment, and subagent snapshot merges alike. */
export function replaceTranscriptItem(
  messages: ChatViewItem[],
  index: number,
  next: ChatViewItem,
): ChatViewItem[] {
  const copy = messages.slice();
  copy[index] = next;
  moveTranscriptIndex(messages, copy, [messages[index]], [next]);
  return copy;
}

/** Copy-on-write append of one row, carrying the index along. */
export function appendTranscriptItem(
  messages: ChatViewItem[],
  item: ChatViewItem,
): ChatViewItem[] {
  const copy = [...messages, item];
  moveTranscriptIndex(messages, copy, [], [item]);
  return copy;
}

// ── Run-state settlement (issue #153) ──
//
// Force a stuck-running subagent to a terminal VIEW state when the only
// real terminal signal (a terminal `subagent_updated` snapshot) never
// arrives — a parent-scoped `tool_result` for the spawning tool, a
// session close/error, a new user turn, or a hydrate that ends mid-run.
// Every settlement stamps `statusAssumed` so a later real `running`
// snapshot can revive it (see `mergeSnapshot`) and a later real terminal
// snapshot wins by rank and clears the flag.

/** Map every `SubagentView` inside a card / workflow-phase container
 *  through `fn`, preserving reference identity for any item (and any
 *  phase) whose agents didn't change — so the transcript array stays
 *  reference-stable where nothing settled. Non-container items pass
 *  through untouched. */
function mapItemSubagents(
  item: ChatViewItem,
  fn: (sub: SubagentView) => SubagentView,
): ChatViewItem {
  if (item.kind === "subagent_run") {
    let changed = false;
    const subs = item.subagents.map((s) => {
      const n = fn(s);
      if (n !== s) changed = true;
      return n;
    });
    return changed ? { ...item, subagents: subs } : item;
  }
  if (item.kind === "workflow_run") {
    let changed = false;
    const phases = item.phases.map((p) => {
      let phaseChanged = false;
      const agents = p.agents.map((s) => {
        const n = fn(s);
        if (n !== s) phaseChanged = true;
        return n;
      });
      if (!phaseChanged) return p;
      changed = true;
      return { ...p, agents };
    });
    return changed ? { ...item, phases } : item;
  }
  return item;
}

function mapAllSubagents(
  messages: ChatViewItem[],
  fn: (sub: SubagentView) => SubagentView,
  includeItem: (item: ChatViewItem) => boolean = () => true,
): ChatViewItem[] {
  const removed: ChatViewItem[] = [];
  const added: ChatViewItem[] = [];
  const next = messages.map((m) => {
    const nm = includeItem(m) ? mapItemSubagents(m, fn) : m;
    if (nm !== m) {
      removed.push(m);
      added.push(nm);
    }
    return nm;
  });
  if (removed.length === 0) return messages;
  moveTranscriptIndex(messages, next, removed, added);
  return next;
}

/** True when at least one subagent anywhere in the transcript is still
 *  running/pending — the O(1) precondition for every settle pass. */
export function hasRunningSubagents(messages: ChatViewItem[]): boolean {
  return transcriptIndex(messages).runningSubagentKeys.size > 0;
}

/**
 * Settle every running subagent (in `subagent_run` cards AND
 * `workflow_run` phases) whose demux key or spawning tool matches a
 * parent-scoped `tool_result`: `sub.id === toolUseId` (Claude keys on
 * the spawning tool_use_id) or `sub.parentItemId === toolUseId`. Sets
 * `completed` (or `failed` when `isError`) + `statusAssumed`. Returns the
 * SAME array reference when nothing matched.
 */
export function settleSubagentsForToolResult(
  messages: ChatViewItem[],
  toolUseId: string,
  isError: boolean,
  now?: number,
): ChatViewItem[] {
  // Almost every parent tool_result belongs to an ordinary tool (Read,
  // Bash, …) with no subagent keyed on it. The index answers that in
  // O(1); only a genuine match pays for the container walk below.
  if (!transcriptIndex(messages).runningSubagentKeys.has(toolUseId)) {
    return messages;
  }
  const target: SubagentViewStatus = isError ? "failed" : "completed";
  return mapAllSubagents(messages, (sub) => {
    if (!isRunning(sub)) return sub;
    if (sub.id !== toolUseId && sub.parentItemId !== toolUseId) return sub;
    const settled: SubagentView = { ...sub, status: target, statusAssumed: true };
    if (now != null) settled.finishedAt = now;
    return settled;
  });
}

/**
 * Force every running/pending subagent (in `subagent_run` cards AND
 * `workflow_run` phases) to the view-only `interrupted` state +
 * `statusAssumed`. Used on session close/error, a new user turn, and the
 * hydrate reconciliation, so a transcript that ends mid-run never renders
 * a perpetual spinner. Returns the SAME array reference when none were
 * running.
 *
 * Cross-provider delegations are exempt: they outlive the parent's turn and
 * session by design, and the backend persists their terminal snapshot
 * (including "Codemux closed before this task finished" after a restart).
 */
export function interruptRunningSubagents(
  messages: ChatViewItem[],
  now?: number,
  includeBackground = true,
  includeWorkflows = true,
): ChatViewItem[] {
  // The common case on a long thread — every new user turn, session close
  // and hydrate settle — is that nothing is running. Skip the map.
  if (!hasRunningSubagents(messages)) return messages;
  return mapAllSubagents(messages, (sub) => {
    if (!isRunning(sub) || isDelegatedRow(sub)) return sub;
    if (!includeBackground && (sub.backgroundTask || isMonitorTask(sub))) return sub;
    const settled: SubagentView = {
      ...sub,
      status: "interrupted",
      statusAssumed: true,
    };
    if (now != null) settled.finishedAt = now;
    return settled;
  }, (item) => includeWorkflows || item.kind !== "workflow_run");
}

// ── Spawn waves (the Subagents pane's grouping) ──

/**
 * One spawn wave: a `subagent_run` card together with the turn that
 * spawned it. The pane folds each wave to a single header row so tens of
 * finished agents read as a handful of groups instead of a growing list.
 */
export interface SubagentWave {
  /** The card id — stable React key and fold-state key. */
  id: string;
  /** Id of the user message that spawned the wave, or null when none
   *  precedes the card (a workflow-only or partially hydrated
   *  transcript). Consecutive waves sharing it came from one turn. */
  promptId: string | null;
  /** First line of that prompt, or null. The pane shows it once as a
   *  divider per turn; the wave's own title is {@link subagentWaveTitle}. */
  prompt: string | null;
  subagents: SubagentView[];
}

/**
 * Group a transcript's subagents by spawn wave, in transcript order.
 *
 * A wave's prompt is the nearest preceding `user_message` in seq order —
 * user messages carry no `turn_id`, but the transcript is sequenced, so
 * the last prompt before a card is the turn that spawned it. The store's
 * array is not seq-ordered (a queued follow-up parks at the tail with a
 * far-future seq, and the card the current turn spawns lands after it),
 * so this walks a seq-sorted copy with the transcript's comparator and
 * skips bubbles still queued: they have not spawned anything yet. A
 * subagent id reported by more than one card stays in the wave that
 * first saw it and takes the latest view, mirroring the reducer's
 * non-regressing merge. Empty cards are skipped.
 */
export function subagentWaves(messages: ChatViewItem[]): SubagentWave[] {
  const waves: SubagentWave[] = [];
  const home = new Map<string, SubagentView[]>();
  let prompt: string | null = null;
  let promptId: string | null = null;
  const ordered = messages.slice();
  ordered.sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));
  for (const item of ordered) {
    if (item.kind === "user_message") {
      if (item.queued || item.inflight) continue;
      // The results turn reads as the trail and divider name it.
      const line = isDelegationResultsMessage(item)
        ? "Delegated results"
        : firstLine(item.text);
      prompt = line.length > 0 ? line : null;
      promptId = prompt == null ? null : item.id;
      continue;
    }
    if (item.kind !== "subagent_run") continue;
    const subagents: SubagentView[] = [];
    for (const subagent of item.subagents) {
      const existing = home.get(subagent.id);
      if (existing) {
        const idx = existing.findIndex((s) => s.id === subagent.id);
        if (idx >= 0) existing[idx] = subagent;
        continue;
      }
      subagents.push(subagent);
      home.set(subagent.id, subagents);
    }
    if (subagents.length > 0) {
      waves.push({ id: item.id, promptId, prompt, subagents });
    }
  }
  if (!waves.some((wave) => wave.subagents.some((view) => view.parentSubagentId))) return waves;
  const links = subagentLocations(messages);
  const children = new Map<string, SubagentView[]>();
  for (const wave of waves) {
    wave.subagents = wave.subagents.filter((view) => {
      const parent = view.parentSubagentId;
      if (!parent || !home.has(parent) || !subagentDepth(view, links)) return true;
      const siblings = children.get(parent) ?? [];
      siblings.push(view);
      children.set(parent, siblings);
      return false;
    });
  }
  const append = (rows: SubagentView[], view: SubagentView) => {
    rows.push(view);
    for (const child of children.get(view.id) ?? []) append(rows, child);
  };
  return waves.filter((wave) => wave.subagents.length > 0).map((wave) => {
    if (!children.size) return wave;
    const subagents: SubagentView[] = [];
    for (const view of wave.subagents) append(subagents, view);
    return { ...wave, subagents };
  });
}

/**
 * Wave header title: what the agents were asked to do. Each agent
 * contributes its spawn description (the "3-5 word" task label), else
 * its name / type; repeats collapse to a count, so a wave reads
 * "Locate host inventory rows" or "Explore ×3 · Verify". Not the user
 * prompt: one orchestrating turn can spawn a dozen waves, and the prompt
 * would title every one of them identically.
 *
 * "Ran N subagents" only when no agent reported a label at all.
 */
export function subagentWaveTitle(wave: SubagentWave): string {
  const counts = new Map<string, number>();
  for (const s of wave.subagents) {
    const label = firstLine(s.description ?? s.name ?? s.agentType ?? "");
    if (label.length === 0) continue;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  // Never a bare "Ran N subagents": an unlabeled wave still names what it
  // is, and the ×N suffix carries the count like any repeated label.
  if (counts.size === 0) {
    const n = wave.subagents.length;
    return n > 1 ? `Subagent ×${n}` : "Subagent";
  }
  return Array.from(counts, ([label, n]) => (n > 1 ? `${label} ×${n}` : label))
    .join(" · ");
}

/**
 * Whole-wave status for the header glyph. Precedence: a failure surfaces
 * even when the wave is folded (failed > running > halted > completed),
 * so a red header is never hidden behind a green one.
 */
export function subagentWaveStatus(
  subagents: readonly SubagentView[],
): SubagentViewStatus {
  let status: SubagentViewStatus = "completed";
  let rank = 0;
  for (const subagent of subagents) {
    const r =
      subagent.status === "failed"
        ? 3
        : isRunning(subagent)
          ? 2
          : subagent.status === "stopped" || subagent.status === "interrupted"
            ? 1
            : 0;
    if (r > rank) {
      rank = r;
      status = isRunning(subagent) ? "running" : subagent.status;
    }
  }
  return status;
}

/**
 * Ordinals for repeated names inside one wave ("Explore 1", "Explore 2").
 * Unique names get null so a lone "Verify" is not suffixed with a
 * pointless "1".
 */
export function subagentOrdinals(
  subagents: readonly SubagentView[],
): Map<string, number | null> {
  const label = (s: SubagentView) => s.name ?? s.agentType ?? "Subagent";
  const counts = new Map<string, number>();
  for (const s of subagents) {
    counts.set(label(s), (counts.get(label(s)) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  const out = new Map<string, number | null>();
  for (const s of subagents) {
    const name = label(s);
    if ((counts.get(name) ?? 0) < 2) {
      out.set(s.id, null);
      continue;
    }
    const next = (seen.get(name) ?? 0) + 1;
    seen.set(name, next);
    out.set(s.id, next);
  }
  return out;
}

// ── Live-first pane model ──

/** Row title for the pane: what the agent was asked to do, else its
 *  name, else its type. */
export function subagentRowTitle(view: SubagentView): string {
  const label = firstLine(view.description ?? view.name ?? view.agentType ?? "");
  return label.length > 0 ? label : "Subagent";
}

/** A settled row that should not fade away: it failed, or something
 *  stopped it before it could report. `interrupted` (the view-only forced
 *  settle) counts as stopped — the user still didn't get a result. */
export function needsAttention(view: SubagentView): boolean {
  return (
    view.status === "failed" ||
    view.status === "stopped" ||
    view.status === "interrupted"
  );
}

/**
 * Everything the live-first pane, its foot line and the tab badge read,
 * derived once from the wave list.
 *
 * - `running` — every running/pending row, newest first (newest wave
 *   first, and within a wave the most recently spawned row first).
 * - `currentWave` — the newest wave with a running row; its title heads
 *   the WORKING section.
 * - `attention` — failed/stopped rows from the turn currently in focus
 *   (the running wave's turn, else the last wave's), newest first, minus
 *   anything the user dismissed. Older turns' failures live in History.
 * - `lastWave` — the newest wave overall, the idle receipt.
 * - `finishedCount` — settled rows across the whole thread.
 */
export interface SubagentPaneModel {
  running: SubagentView[];
  currentWave: SubagentWave | null;
  attention: SubagentView[];
  lastWave: SubagentWave | null;
  finishedCount: number;
}

export function subagentPaneModel(
  waves: readonly SubagentWave[],
  dismissed: ReadonlySet<string> = new Set(),
): SubagentPaneModel {
  const running: SubagentView[] = [];
  let currentWave: SubagentWave | null = null;
  let finishedCount = 0;
  for (let i = waves.length - 1; i >= 0; i--) {
    const wave = waves[i];
    for (let j = wave.subagents.length - 1; j >= 0; j--) {
      const sub = wave.subagents[j];
      if (isRunning(sub)) {
        running.push(sub);
        currentWave ??= wave;
      } else {
        finishedCount += 1;
      }
    }
  }
  const lastWave = waves[waves.length - 1] ?? null;
  const focus = currentWave ?? lastWave;
  const attention: SubagentView[] = [];
  if (focus) {
    for (let i = waves.length - 1; i >= 0; i--) {
      const wave = waves[i];
      // Same turn as the focused wave. Waves without a prompt only match
      // themselves so unrelated prompt-less cards don't chain together.
      const sameTurn =
        wave === focus ||
        (focus.promptId != null && wave.promptId === focus.promptId);
      if (!sameTurn) continue;
      for (let j = wave.subagents.length - 1; j >= 0; j--) {
        const sub = wave.subagents[j];
        if (needsAttention(sub) && !dismissed.has(sub.id)) attention.push(sub);
      }
    }
  }
  return { running, currentWave, attention, lastWave, finishedCount };
}

/** When the wave settled: the latest `finishedAt` among its rows, or null
 *  while any row is still running or no row carries a stamp. */
export function subagentWaveSettledAt(wave: SubagentWave): number | null {
  let latest: number | null = null;
  for (const sub of wave.subagents) {
    if (isRunning(sub)) return null;
    if (sub.finishedAt != null) latest = Math.max(latest ?? 0, sub.finishedAt);
  }
  return latest;
}

/** "settled just now" / "settled 4m ago" / "settled 2h ago" / "settled 3d ago". */
export function formatSettledAgo(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return "settled just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `settled ${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `settled ${h}h ago`;
  return `settled ${Math.floor(h / 24)}d ago`;
}

// ── History sub-view ──

export type SubagentHistoryFilter = "all" | "done" | "failed" | "stopped";

export function matchesHistoryFilter(
  view: SubagentView,
  filter: SubagentHistoryFilter,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "done":
      return view.status === "completed";
    case "failed":
      return view.status === "failed";
    case "stopped":
      return view.status === "stopped" || view.status === "interrupted";
  }
}

/** One turn's worth of waves for the History list: the prompt divider
 *  and its waves, newest wave first. */
export interface SubagentHistoryGroup {
  promptId: string | null;
  prompt: string | null;
  waves: SubagentWave[];
}

/**
 * The full record, newest first, grouped by the prompt that spawned each
 * run of waves. Consecutive waves sharing a prompt collapse under one
 * divider; prompt-less waves each stand alone so a hydrated gap never
 * borrows a neighbour's prompt.
 */
export function subagentHistoryGroups(
  waves: readonly SubagentWave[],
): SubagentHistoryGroup[] {
  const groups: SubagentHistoryGroup[] = [];
  for (let i = waves.length - 1; i >= 0; i--) {
    const wave = waves[i];
    const head = groups[groups.length - 1];
    if (head && wave.promptId != null && head.promptId === wave.promptId) {
      head.waves.push(wave);
    } else {
      groups.push({ promptId: wave.promptId, prompt: wave.prompt, waves: [wave] });
    }
  }
  return groups;
}

// ── Deck summary (tab badge + status foot) ──

export interface SubagentDeckSummary {
  /** `subagent_run` cards in the thread — the pane's availability gate. */
  groups: number;
  running: number;
  /** Undismissed failed/stopped rows in the focused turn. */
  attention: number;
  finished: number;
}

export function subagentDeckSummary(
  messages: ChatViewItem[],
  dismissed: ReadonlySet<string> = new Set(),
): SubagentDeckSummary {
  // Recomputed on every transcript delta by the deck. Most threads never
  // spawn a subagent, so answer that without paying for the wave sort.
  if (!messages.some((item) => item.kind === "subagent_run")) {
    return { groups: 0, running: 0, attention: 0, finished: 0 };
  }
  const waves = subagentWaves(messages);
  const model = subagentPaneModel(waves, dismissed);
  return {
    groups: waves.length,
    running: model.running.length,
    attention: model.attention.length,
    finished: model.finishedCount,
  };
}
