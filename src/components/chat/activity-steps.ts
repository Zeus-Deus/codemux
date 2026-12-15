import { nativeToolCall, presentationToolName } from "@/lib/agent-chat/native-tool-call";
import {
  formatElapsed,
  isRunning,
  subagentGroupRollup,
} from "@/lib/agent-chat/subagents";
import type {
  ReasoningItem,
  SubagentRunItem,
  SubagentView,
  ToolCallItem,
} from "@/lib/agent-chat/types";

import type { ActivityStep, WorkEntry } from "./transcript-slots";
import { computeLineDiff } from "./DiffView";
import { describeToolCall } from "./ToolCallStatus";
import { isRecord } from "@/lib/is-record";
import { strOrNull } from "@/lib/agent-chat/tool-fields";

export type StepStatus = "running" | "done" | "error" | "unconfirmed";

export interface StepView {
  id: string;
  verb: string;
  summary: string;
  meta: string;
  status: StepStatus;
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
};

function isReasoning(step: ActivityStep): step is ReasoningItem {
  return step.kind === "reasoning";
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim().length > 0) ?? "";
  return line.trim();
}

export function stepStatus(step: ActivityStep): StepStatus {
  if (isReasoning(step)) return step.streaming ? "running" : "done";
  if (step.status === "unconfirmed") return "unconfirmed";
  if (step.status === "running") return "running";
  if (step.status === "error") return "error";
  return "done";
}

export function describeStep(step: ActivityStep): { verb: string; summary: string } {
  if (isReasoning(step)) {
    return { verb: "think", summary: firstLine(step.text) };
  }
  const { target, argument } = describeToolCall(step);
  const summary = [target, argument].filter(Boolean).join(" ");
  const name = presentationToolName(step);
  const verb = VERB_BY_TOOL[name] ?? name.toLowerCase();
  return { verb, summary };
}

export function stepMeta(step: ActivityStep): string {
  const status = stepStatus(step);
  if (status === "unconfirmed") return "outcome unconfirmed";
  if (status === "running") return "running";
  if (status === "error") return "failed";
  if (isReasoning(step)) return "";
  switch (presentationToolName(step)) {
    case "Edit":
    case "MultiEdit":
    case "Write": {
      const counts = editCounts(step);
      return counts ? `+${counts.added} −${counts.removed}` : "done";
    }
    case "Grep": {
      const hits = grepHitCount(step.result_content);
      return hits != null ? `${hits} hit${hits === 1 ? "" : "s"}` : "done";
    }
    case "Bash":
      return "ok";
    default:
      return "done";
  }
}

export function stepDurationMs(step: ActivityStep): number | null {
  if (stepStatus(step) === "running") return null;
  const ms = isReasoning(step)
    ? (step.duration_ms ?? null)
    : step.started_at != null && step.completed_at != null
      ? step.completed_at - step.started_at
      : null;
  return ms != null && ms >= 1000 ? ms : null;
}

export function stepElapsedLabel(startedAt: number, now: number): string {
  const ms = now - startedAt;
  return ms >= 1000 ? formatActivityDuration(ms) : "";
}

export function toStepView(step: ActivityStep): StepView {
  const { verb, summary } = describeStep(step);
  const duration = stepDurationMs(step);
  const meta = [stepMeta(step), duration != null ? formatActivityDuration(duration) : ""]
    .filter(Boolean)
    .join(" · ");
  return { id: step.id, verb, summary, meta, status: stepStatus(step) };
}

const TRACE_VERBS: Record<string, { running: string; done: string; error: string }> = {
  Read: { running: "Reading", done: "Read", error: "Failed to read" },
  Write: { running: "Writing", done: "Wrote", error: "Failed to write" },
  Edit: { running: "Editing", done: "Edited", error: "Failed to edit" },
  MultiEdit: { running: "Editing", done: "Edited", error: "Failed to edit" },
  NotebookEdit: { running: "Editing", done: "Edited", error: "Failed to edit" },
  Bash: { running: "Running", done: "Ran", error: "Failed to run" },
  Glob: { running: "Listing", done: "Listed", error: "Failed to list" },
  Grep: { running: "Searching for", done: "Searched for", error: "Failed to search for" },
  WebFetch: { running: "Fetching", done: "Fetched", error: "Failed to fetch" },
  WebSearch: {
    running: "Searching the web for",
    done: "Searched the web for",
    error: "Failed to search the web for",
  },
  TodoWrite: { running: "Updating tasks", done: "Updated tasks", error: "Failed to update tasks" },
};

export interface TraceStepTitle {
  verb: string;
  target: string | null;
  argument: string | null;
}

export function traceStepTitle(step: ActivityStep): TraceStepTitle {
  if (isReasoning(step)) {
    return { verb: "", target: firstLine(step.text) || null, argument: null };
  }
  const described = describeToolCall(step);
  const status = stepStatus(step);
  const name = presentationToolName(step);
  const verbs = TRACE_VERBS[name];
  let verb: string;
  if (status === "unconfirmed") {
    verb = `Started ${verbs ? verbs.running.toLowerCase() : `calling ${name}`}`;
  } else if (verbs) {
    verb = status === "running" ? verbs.running : status === "error" ? verbs.error : verbs.done;
  } else if (!described.verb.startsWith("Called ")) {
    verb = described.verb;
  } else {
    verb =
      status === "running"
        ? `Calling ${name}`
        : status === "error"
          ? `Failed to call ${name}`
          : `Called ${name}`;
  }
  return { verb, target: described.target, argument: described.argument };
}

export function traceStepDescription(step: ActivityStep): string {
  const meta = stepMeta(step);
  const keep = meta === "ok" || meta === "done" || meta === "failed" ? "" : meta;
  const duration = stepDurationMs(step);
  return [keep, duration != null ? formatActivityDuration(duration) : ""]
    .filter(Boolean)
    .join(" · ");
}

export function isSubagentRun(entry: WorkEntry): entry is SubagentRunItem {
  return entry.kind === "subagent_run";
}

export function subagentRunStatus(run: Pick<SubagentRunItem, "subagents">): StepStatus {
  if (run.subagents.some(isRunning)) return "running";
  if (run.subagents.some((subagent) => subagent.status === "failed")) {
    return "error";
  }
  return "done";
}

export function subagentPreview(subagents: readonly SubagentView[]): string {
  const labels: string[] = [];
  for (const subagent of subagents) {
    const label = (subagent.name ?? subagent.agentType)?.trim();
    if (!label || labels.includes(label)) continue;
    labels.push(label);
    if (labels.length === 3) break;
  }
  return labels.length > 0 ? labels.join(" · ") : "working in parallel";
}

export function subagentRunMeta(run: SubagentRunItem, now: number): string {
  const rollup = subagentGroupRollup(run.subagents, now);
  if (rollup.activeCount > 0) {
    return `${rollup.doneCount} done · ${rollup.activeCount} active`;
  }
  const tools = `${rollup.toolCount} ${rollup.toolCount === 1 ? "tool" : "tools"}`;
  return rollup.elapsedMs == null
    ? tools
    : `${tools} · ${formatElapsed(rollup.elapsedMs)}`;
}

export interface WorkLogTotals {
  label: string;
  failed: number;
}

export function workLogTotals(entries: readonly WorkEntry[]): WorkLogTotals {
  let tools = 0;
  let subagents = 0;
  let failed = 0;
  for (const entry of entries) {
    if (entry.kind === "tool_call") {
      tools += 1;
      if (entry.status === "error") failed += 1;
    } else if (entry.kind === "subagent_run") {
      subagents += entry.subagents.length;
      failed += entry.subagents.filter((s) => s.status === "failed").length;
    }
  }
  const parts: string[] = [];
  if (tools > 0) parts.push(`${tools} ${tools === 1 ? "tool" : "tools"}`);
  if (subagents > 0) {
    parts.push(`${subagents} ${subagents === 1 ? "subagent" : "subagents"}`);
  }
  return { label: parts.join(" · "), failed };
}

export interface ActivityCounts {
  total: number;
  done: number;
  running: number;
  failed: number;
}

export function deriveActivityCounts(steps: ActivityStep[]): ActivityCounts {
  let running = 0;
  let failed = 0;
  for (const s of steps) {
    const st = stepStatus(s);
    if (st === "running") running += 1;
    else if (st === "error") failed += 1;
  }
  return { total: steps.length, running, failed, done: steps.length - running - failed };
}

export function deriveWorkingCounter(steps: ActivityStep[]): string {
  const { done, running, failed } = deriveActivityCounts(steps);
  let out = `${done} done · ${running} running`;
  if (failed > 0) out += ` · ${failed} failed`;
  return out;
}

export type ToolFamily = "read" | "edit" | "command" | "web" | "other";

const FAMILY_BY_TOOL: Record<string, ToolFamily> = {
  Read: "read",
  Grep: "read",
  Glob: "read",
  WebSearch: "web",
  WebFetch: "web",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Bash: "command",
};

export function deriveActivitySummary(steps: ActivityStep[]): string {
  let reads = 0;
  let edits = 0;
  let commands = 0;
  let webCount = 0;
  let other = 0;
  for (const s of steps) {
    if (isReasoning(s)) continue;
    switch (FAMILY_BY_TOOL[presentationToolName(s)] ?? "other") {
      case "read":
        reads += 1;
        break;
      case "edit":
        edits += 1;
        break;
      case "command":
        commands += 1;
        break;
      case "web":
        webCount += 1;
        break;
      default:
        other += 1;
    }
  }
  const reading = reads + webCount;
  const onlyReads = reading > 0 && edits === 0 && commands === 0;
  const onlyEdits = edits > 0 && reading === 0 && commands === 0;
  const onlyCommands = commands > 0 && reading === 0 && edits === 0;
  if (onlyReads) return "Explored the codebase";
  if (onlyEdits) return "Edited files";
  if (onlyCommands) return "Ran commands";
  if (edits > 0 && reading > 0 && commands === 0) return "Explored and edited files";
  if (commands > 0) return "Ran commands and inspected the code";
  const toolCount = reads + edits + commands + webCount + other;
  return `Worked through ${toolCount} step${toolCount === 1 ? "" : "s"}`;
}

export function deriveActivityDurationMs(steps: ActivityStep[]): number | null {
  let minStart = Infinity;
  let maxEnd = -Infinity;
  for (const s of steps) {
    if (isReasoning(s)) {
      if (s.started_at != null) {
        minStart = Math.min(minStart, s.started_at);
        if (s.duration_ms != null) {
          maxEnd = Math.max(maxEnd, s.started_at + s.duration_ms);
        }
      }
      continue;
    }
    if (s.started_at != null) minStart = Math.min(minStart, s.started_at);
    if (s.completed_at != null) maxEnd = Math.max(maxEnd, s.completed_at);
  }
  if (!Number.isFinite(minStart) || !Number.isFinite(maxEnd)) return null;
  const span = maxEnd - minStart;
  return span >= 1000 ? span : null;
}

export function formatActivityDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

export interface EditCounts {
  added: number;
  removed: number;
}

const editCountsCache = new WeakMap<ToolCallItem, EditCounts | null>();

export function editCounts(item: ToolCallItem): EditCounts | null {
  if (editCountsCache.has(item)) return editCountsCache.get(item) ?? null;
  const counts = computeEditCounts(item);
  editCountsCache.set(item, counts);
  return counts;
}

function computeEditCounts(item: ToolCallItem): EditCounts | null {
  const native = nativeToolCall(item);
  if (native?.kind === "file_change") {
    if (native.changes.length === 0) return null;
    return native.changes.reduce(
      (sum, change) => ({ added: sum.added + change.added, removed: sum.removed + change.removed }),
      { added: 0, removed: 0 },
    );
  }
  const input = isRecord(item.input) ? item.input : null;
  if (!input) return null;
  let oldText: string;
  let newText: string;
  switch (item.tool_name) {
    case "Write": {
      const content = strOrNull(input.content) ?? strOrNull(input.contents);
      if (content == null) return null;
      oldText = "";
      newText = content;
      break;
    }
    case "MultiEdit": {
      const edits = Array.isArray(input.edits) ? input.edits : [];
      const olds: string[] = [];
      const news: string[] = [];
      for (const edit of edits) {
        if (!isRecord(edit)) continue;
        const o = strOrNull(edit.old_string);
        const nw = strOrNull(edit.new_string);
        if (o != null) olds.push(o);
        if (nw != null) news.push(nw);
      }
      if (olds.length === 0 && news.length === 0) return null;
      oldText = olds.join("\n");
      newText = news.join("\n");
      break;
    }
    case "NotebookEdit": {
      const source = strOrNull(input.new_source);
      if (source == null) return null;
      oldText = "";
      newText = source;
      break;
    }
    default: {
      const o = strOrNull(input.old_string);
      const nw = strOrNull(input.new_string);
      if (o == null && nw == null) return null;
      oldText = o ?? "";
      newText = nw ?? "";
    }
  }
  const rows = computeLineDiff(oldText, newText);
  return {
    added: rows.filter((r) => r.type === "add").length,
    removed: rows.filter((r) => r.type === "remove").length,
  };
}

function grepHitCount(result: unknown): number | null {
  const text = contentToString(result);
  if (!text) return null;
  let count = 0;
  for (const line of text.split("\n")) {
    if (/^.+?:\d+:/.test(line)) count += 1;
  }
  return count;
}

function contentToString(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((entry) => {
        if (typeof entry === "string") return entry;
        if (
          typeof entry === "object" &&
          entry !== null &&
          "text" in entry &&
          typeof (entry as { text: unknown }).text === "string"
        ) {
          return (entry as { text: string }).text;
        }
        return "";
      })
      .join("\n");
  }
  return "";
}
