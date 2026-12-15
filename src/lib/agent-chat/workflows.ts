import type { WorkflowSnapshot } from "@/tauri/events";

import { subagentElapsedMs } from "./subagents";
import type {
  ChatViewItem,
  SubagentView,
  WorkflowPhaseView,
  WorkflowRunItem,
  WorkflowRunStatus,
} from "./types";

const WORKFLOW_STATUS_RANK: Record<WorkflowRunStatus, number> = {
  pending_approval: 0,
  running: 1,
  completed: 2,
  failed: 2,
  stopped: 2,
};

/** Merge an incoming wire status without regressing a terminal run back
 *  to `running`/`pending_approval` (e.g. a stray duplicate launch
 *  snapshot arriving after completion). Approval-linkage transitions
 *  (`request_opened` / `request_resolved`) bypass this — they set
 *  `status` directly since they represent an out-of-band decision, not a
 *  workflow snapshot. */
export function mergeWorkflowStatus(
  current: WorkflowRunStatus,
  incoming: WorkflowRunStatus,
): WorkflowRunStatus {
  if (WORKFLOW_STATUS_RANK[incoming] < WORKFLOW_STATUS_RANK[current]) return current;
  return incoming;
}

function isWorkflowRunStatus(s: string): s is WorkflowRunStatus {
  return (
    s === "pending_approval" ||
    s === "running" ||
    s === "completed" ||
    s === "failed" ||
    s === "stopped"
  );
}

export function newWorkflowRunItem(
  id: string,
  seq: number,
  startedAt: number,
  snap: WorkflowSnapshot,
): WorkflowRunItem {
  const plannedPhases = (snap.phases ?? []).map((p) => ({
    title: p.title,
    detail: p.detail ?? null,
  }));
  return {
    kind: "workflow_run",
    id,
    seq,
    workflowId: snap.workflow_id,
    status: isWorkflowRunStatus(snap.status) ? snap.status : "running",
    name: snap.name ?? null,
    description: snap.description ?? null,
    script: snap.script ?? null,
    plannedPhases,
    phases: plannedPhases.map((p) => ({ title: p.title, detail: p.detail, agents: [] })),
    resultText: snap.result_text ?? null,
    totalTokens: snap.total_tokens ?? null,
    agentCount: snap.agent_count ?? null,
    startedAt,
    durationMs: snap.duration_ms ?? null,
    approvalRequestId: null,
  };
}

export function mergeWorkflowSnapshot(
  item: WorkflowRunItem,
  snap: WorkflowSnapshot,
): WorkflowRunItem {
  const next: WorkflowRunItem = { ...item };
  if (isWorkflowRunStatus(snap.status)) {
    next.status = mergeWorkflowStatus(item.status, snap.status);
  }
  if (snap.name != null) next.name = snap.name;
  if (snap.description != null) next.description = snap.description;
  if (snap.script != null) next.script = snap.script;
  if (snap.phases != null && snap.phases.length > 0 && item.plannedPhases.length === 0) {
    const plannedPhases = snap.phases.map((p) => ({ title: p.title, detail: p.detail ?? null }));
    next.plannedPhases = plannedPhases;
    next.phases = plannedPhases.map((p) => {
      const existing = item.phases.find((ph) => ph.title === p.title);
      return { title: p.title, detail: p.detail, agents: existing?.agents ?? [] };
    });
  }
  if (snap.result_text != null) next.resultText = snap.result_text;
  if (snap.total_tokens != null) next.totalTokens = snap.total_tokens;
  if (snap.agent_count != null) next.agentCount = snap.agent_count;
  if (snap.duration_ms != null) next.durationMs = snap.duration_ms;
  return next;
}

export function workflowRunItems(messages: ChatViewItem[]): WorkflowRunItem[] {
  return messages.filter((m): m is WorkflowRunItem => m.kind === "workflow_run");
}

export function activeWorkflowRun(messages: ChatViewItem[]): WorkflowRunItem | null {
  const items = workflowRunItems(messages);
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].status === "running" || items[i].status === "pending_approval") {
      return items[i];
    }
  }
  return null;
}

export function latestWorkflowRun(messages: ChatViewItem[]): WorkflowRunItem | null {
  const items = workflowRunItems(messages);
  return items.length > 0 ? items[items.length - 1] : null;
}

export function countRunningWorkflowAgents(messages: ChatViewItem[]): number {
  let n = 0;
  for (const item of workflowRunItems(messages)) {
    for (const phase of item.phases) {
      for (const agent of phase.agents) {
        if (agent.status === "running") n += 1;
      }
    }
  }
  return n;
}

export interface WorkflowPhaseStats {
  total: number;
  running: number;
  done: number;
  failed: number;
  tokens: number;
  elapsedMs: number;
}

export function workflowPhaseStats(
  phase: WorkflowPhaseView,
  now: number = Date.now(),
): WorkflowPhaseStats {
  let running = 0;
  let done = 0;
  let failed = 0;
  let tokens = 0;
  let minStart: number | null = null;
  let maxEnd: number | null = null;
  for (const agent of phase.agents) {
    if (agent.status === "running" || agent.status === "pending") running += 1;
    else if (agent.status === "completed") done += 1;
    else if (
      agent.status === "failed" ||
      agent.status === "stopped" ||
      agent.status === "interrupted"
    )
      failed += 1;
    if (agent.totalTokens != null) tokens += agent.totalTokens;
    if (agent.startedAt != null) {
      minStart = minStart == null ? agent.startedAt : Math.min(minStart, agent.startedAt);
      const elapsed = subagentElapsedMs(agent, now);
      if (elapsed != null) {
        const end = agent.startedAt + elapsed;
        maxEnd = maxEnd == null ? end : Math.max(maxEnd, end);
      }
    }
  }
  const elapsedMs = minStart != null && maxEnd != null ? Math.max(0, maxEnd - minStart) : 0;
  return { total: phase.agents.length, running, done, failed, tokens, elapsedMs };
}

export type WorkflowPhaseStatus =
  | "pending"
  | "running"
  | "done"
  | "failed"
  | "stopped"
  | "skipped";

export function workflowPhaseStatus(
  phase: WorkflowPhaseView,
  runStatus: WorkflowRunStatus,
): WorkflowPhaseStatus {
  const hasRunning = phase.agents.some((a) => a.status === "running" || a.status === "pending");
  if (hasRunning) return "running";
  if (phase.agents.length > 0) {
    const allTerminal = phase.agents.every(
      (a) =>
        a.status === "completed" ||
        a.status === "failed" ||
        a.status === "stopped" ||
        a.status === "interrupted",
    );
    if (!allTerminal) return "pending";
    if (phase.agents.some((a) => a.status === "failed")) return "failed";
    if (phase.agents.every((a) => a.status === "completed")) return "done";
    return "stopped";
  }
  if (runStatus === "completed") return "done";
  if (runStatus === "failed" || runStatus === "stopped") return "skipped";
  return "pending";
}

export interface WorkflowRunStats {
  agents: number;
  tokens: number;
  elapsedMs: number;
  phasesDone: number;
  phasesTotal: number;
  currentPhaseIndex: number;
}

export function workflowRunStats(
  item: WorkflowRunItem,
  now: number = Date.now(),
): WorkflowRunStats {
  const allAgents = item.phases.flatMap((p) => p.agents);
  const tokens =
    item.totalTokens ?? allAgents.reduce((sum, a) => sum + (a.totalTokens ?? 0), 0);
  const terminal =
    item.status === "completed" || item.status === "failed" || item.status === "stopped";
  const elapsedMs = terminal
    ? item.durationMs ?? Math.max(0, now - item.startedAt)
    : Math.max(0, now - item.startedAt);
  const phasesTotal = Math.max(item.plannedPhases.length, item.phases.length);
  const statuses = item.phases.map((p) => workflowPhaseStatus(p, item.status));
  const phasesDone = statuses.filter((s) => s === "done" || s === "failed").length;
  const runningIndex = statuses.findIndex((s) => s === "running");
  const currentPhaseIndex = runningIndex >= 0 ? runningIndex : statuses.length;
  return {
    agents: allAgents.length,
    tokens,
    elapsedMs,
    phasesDone,
    phasesTotal,
    currentPhaseIndex,
  };
}

export interface FindingBadge {
  label: string;
  tone: "green" | "red" | "muted";
}

export function subagentFindingBadge(view: SubagentView): FindingBadge | null {
  if (!view.resultText) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(view.resultText);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const arr = obj.findings ?? obj.bugs ?? obj.issues;
  if (!Array.isArray(arr)) return null;
  if (arr.length === 0) return { label: "clean", tone: "green" };
  return { label: `${arr.length} issue${arr.length === 1 ? "" : "s"}`, tone: "red" };
}
