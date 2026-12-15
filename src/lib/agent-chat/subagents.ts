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

const STATUS_RANK: Record<SubagentViewStatus, number> = {
  pending: 0,
  running: 1,
  completed: 2,
  failed: 2,
  stopped: 2,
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

export function toneIndexForId(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) {
    h = (h * 31 + id.charCodeAt(i)) | 0;
  }
  return Math.abs(h) % 5;
}

export function newSubagentView(id: string, startedAt: number): SubagentView {
  return {
    id,
    status: "pending",
    items: [],
    startedAt,
    toneIndex: toneIndexForId(id),
  };
}

export function mergeSnapshot(
  view: SubagentView,
  snap: SubagentSnapshot,
  now?: number,
): SubagentView {
  const next: SubagentView = { ...view };
  const status = snap.metadata_only ? "pending" : snap.status;
  if (
    status === "running" &&
    (view.status === "interrupted" || view.statusAssumed)
  ) {
    next.status = "running";
    next.statusAssumed = false;
  } else {
    next.status = mergeStatus(view.status, status);
    if (
      view.statusAssumed &&
      next.status === status &&
      status !== "pending"
    ) {
      next.statusAssumed = false;
    }
  }
  if (snap.background_task) next.backgroundTask = true;
  if (snap.task_id != null) next.taskId = snap.task_id;
  if (snap.parent_item_id != null) next.parentItemId = snap.parent_item_id;
  if (snap.parent_subagent_id != null) next.parentSubagentId = snap.parent_subagent_id;
  if (snap.name != null) next.name = snap.name;
  if (snap.agent_type != null) next.agentType = snap.agent_type;
  if (snap.description != null) next.description = snap.description;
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

export function subagentToolCount(view: SubagentView): number {
  if (view.toolUseCount != null) return view.toolUseCount;
  return view.items.filter((i) => i.kind === "tool_call").length;
}

export function subagentElapsedMs(
  view: SubagentView,
  now: number,
): number | null {
  if (view.durationMs != null) return view.durationMs;
  if (view.startedAt == null) return null;
  if (isRunning(view)) return Math.max(0, now - view.startedAt);
  if (view.finishedAt != null && !isDelegatedRow(view)) {
    return Math.max(0, view.finishedAt - view.startedAt);
  }
  return null;
}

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

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}m ${s.toString().padStart(2, "0")}s`;
}

export function subagentElapsedLabel(view: SubagentView, now: number): string {
  const ms = subagentElapsedMs(view, now);
  return ms == null ? "" : formatElapsed(ms);
}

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

export function latestToolCall(view: SubagentView): ToolCallItem | null {
  for (let i = view.items.length - 1; i >= 0; i--) {
    const item = view.items[i];
    if (item.kind === "tool_call") return item;
  }
  return null;
}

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

export function subagentRunItems(messages: ChatViewItem[]): SubagentRunItem[] {
  return messages.filter(
    (m): m is SubagentRunItem => m.kind === "subagent_run",
  );
}

export function isLiveActivity(
  view: SubagentView,
  streaming: boolean,
): boolean {
  if (!isRunning(view)) return false;
  if (isMonitorTask(view) || isDelegatedRow(view)) return false;
  return streaming || !view.backgroundTask;
}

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

export function subagentOrdinal(messages: ChatViewItem[], id: string): number {
  for (const card of subagentRunItems(messages)) {
    const idx = card.subagents.findIndex((s) => s.id === id);
    if (idx >= 0) return idx + 1;
  }
  return 0;
}

export interface RunningSubagentEntry {
  subagent: SubagentView;
  cardId: string;
  cardIndex: number;
  fromLabel: string | null;
}

export function isMonitorTask(view: SubagentView): boolean {
  return view.taskKind === "monitor";
}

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

export function runningDelegations(messages: ChatViewItem[]): SubagentView[] {
  if (!hasRunningSubagents(messages)) return [];
  const out: SubagentView[] = [];
  for (const card of subagentRunItems(messages)) {
    for (const sub of card.subagents) {
      if (isDelegatedRow(sub) && isRunning(sub)) out.push(sub);
    }
  }
  return out;
}

export interface TranscriptIndex {
  workflowCount: number;
  permissionRequestCount: number;
  toolUseIds: Map<string, number>;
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

export function transcriptIndex(messages: ChatViewItem[]): TranscriptIndex {
  let index = transcriptIndexes.get(messages);
  if (!index) {
    index = buildTranscriptIndex(messages);
    transcriptIndexes.set(messages, index);
  }
  return index;
}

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

export function appendTranscriptItem(
  messages: ChatViewItem[],
  item: ChatViewItem,
): ChatViewItem[] {
  const copy = [...messages, item];
  moveTranscriptIndex(messages, copy, [], [item]);
  return copy;
}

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

export function hasRunningSubagents(messages: ChatViewItem[]): boolean {
  return transcriptIndex(messages).runningSubagentKeys.size > 0;
}

export function settleSubagentsForToolResult(
  messages: ChatViewItem[],
  toolUseId: string,
  isError: boolean,
  now?: number,
): ChatViewItem[] {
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

export function interruptRunningSubagents(
  messages: ChatViewItem[],
  now?: number,
  includeBackground = true,
  includeWorkflows = true,
): ChatViewItem[] {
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

export interface SubagentWave {
  id: string;
  promptId: string | null;
  prompt: string | null;
  subagents: SubagentView[];
}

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

export function subagentWaveTitle(wave: SubagentWave): string {
  const counts = new Map<string, number>();
  for (const s of wave.subagents) {
    const label = firstLine(s.description ?? s.name ?? s.agentType ?? "");
    if (label.length === 0) continue;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  if (counts.size === 0) {
    const n = wave.subagents.length;
    return n > 1 ? `Subagent ×${n}` : "Subagent";
  }
  return Array.from(counts, ([label, n]) => (n > 1 ? `${label} ×${n}` : label))
    .join(" · ");
}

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

export function subagentRowTitle(view: SubagentView): string {
  const label = firstLine(view.description ?? view.name ?? view.agentType ?? "");
  return label.length > 0 ? label : "Subagent";
}

export function needsAttention(view: SubagentView): boolean {
  return (
    view.status === "failed" ||
    view.status === "stopped" ||
    view.status === "interrupted"
  );
}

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

export function subagentWaveSettledAt(wave: SubagentWave): number | null {
  let latest: number | null = null;
  for (const sub of wave.subagents) {
    if (isRunning(sub)) return null;
    if (sub.finishedAt != null) latest = Math.max(latest ?? 0, sub.finishedAt);
  }
  return latest;
}

export function formatSettledAgo(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return "settled just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `settled ${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `settled ${h}h ago`;
  return `settled ${Math.floor(h / 24)}d ago`;
}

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

export interface SubagentHistoryGroup {
  promptId: string | null;
  prompt: string | null;
  waves: SubagentWave[];
}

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

export interface SubagentDeckSummary {
  groups: number;
  running: number;
  attention: number;
  finished: number;
}

export function subagentDeckSummary(
  messages: ChatViewItem[],
  dismissed: ReadonlySet<string> = new Set(),
): SubagentDeckSummary {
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
