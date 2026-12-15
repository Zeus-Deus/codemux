import type { FollowUpTaskRow } from "@/tauri/commands";
import type { AgentChatProviderKind, ChatModelInfo } from "@/tauri/types";

import {
  delegationRow,
  isDelegatedRow,
  isLivePhase,
  providerKindOf,
  type DelegationPhase,
} from "./delegation";
import type { ChatViewItem, SubagentView, ToolCallItem } from "./types";
import { isRecord } from "@/lib/is-record";

/**
 * Suggested follow-up tasks, frontend half of the contract.
 *
 * A Claude or Codex chat calls the host tool `suggest_tasks` when it notices
 * work outside the current request. Nothing starts: the call's input is the
 * list of tasks, and the transcript renders it as a card. A task the user
 * starts runs as its own workspace on its own git worktree; the backend
 * reports it on the parent like a delegation (`delegate:<child>` row) with
 * `parent_item_id = "<tool_use_id>#<index>"`, and keeps a durable row per
 * started task (`follow_up_list`).
 *
 * Pure and side-effect-free so every parser is unit-testable.
 */

const TOOL_NAME = /(?:^|__)codemux__suggest_tasks$/;
const CODEX_ENVELOPES = new Set(["dynamicToolCall", "mcpToolCall"]);

export const MAX_SUGGESTED_TASKS = 5;

export interface SuggestedTask {
  title: string;
  task: string;
  provider: AgentChatProviderKind | null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function toolCall(item: ToolCallItem): { name: string; args: unknown } {
  const input = item.input;
  if (CODEX_ENVELOPES.has(item.tool_name) && isRecord(input) && typeof input.tool === "string") {
    let args = input.arguments;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = null;
      }
    }
    return { name: input.tool, args };
  }
  return { name: item.tool_name, args: input };
}

export function isSuggestToolName(name: string): boolean {
  return TOOL_NAME.test(name);
}

export function suggestedTasksOf(item: ToolCallItem): SuggestedTask[] | null {
  const { name, args } = toolCall(item);
  if (!isSuggestToolName(name) || !isRecord(args) || !Array.isArray(args.tasks)) return null;
  const tasks: SuggestedTask[] = [];
  for (const entry of args.tasks.slice(0, MAX_SUGGESTED_TASKS)) {
    if (!isRecord(entry)) continue;
    const task = text(entry.task);
    if (!task) continue;
    const title =
      text(entry.title).replace(/\s+/g, " ") || task.split("\n")[0].trim().slice(0, 60);
    tasks.push({ title, task, provider: providerKindOf(text(entry.provider) || null) });
  }
  return tasks;
}

const tasksCache = new WeakMap<ToolCallItem, SuggestedTask[] | null>();

export function cachedSuggestedTasks(item: ToolCallItem): SuggestedTask[] | null {
  if (tasksCache.has(item)) return tasksCache.get(item) ?? null;
  const tasks = suggestedTasksOf(item);
  tasksCache.set(item, tasks);
  return tasks;
}

export function isSuggestToolCall(item: ChatViewItem): item is ToolCallItem {
  if (item.kind !== "tool_call" || item.status === "error") return false;
  const name = item.tool_name;
  if (!CODEX_ENVELOPES.has(name) && !isSuggestToolName(name)) return false;
  const tasks = cachedSuggestedTasks(item);
  return tasks != null && tasks.length > 0;
}

export function suggestionKey(toolUseId: string, index: number): string {
  return `${toolUseId}#${index}`;
}

export function linkSuggestedTasks(messages: readonly ChatViewItem[]): {
  viewByKey: Map<string, SubagentView>;
  claimed: Set<string>;
} {
  const viewByKey = new Map<string, SubagentView>();
  const claimed = new Set<string>();
  const calls = new Set<string>();
  for (const item of messages) {
    if (isSuggestToolCall(item)) calls.add(item.tool_use_id);
  }
  if (calls.size === 0) return { viewByKey, claimed };
  for (const item of messages) {
    if (item.kind !== "subagent_run") continue;
    for (const view of item.subagents) {
      const key = view.parentItemId;
      if (!key || !isDelegatedRow(view)) continue;
      const hash = key.lastIndexOf("#");
      if (hash <= 0 || !calls.has(key.slice(0, hash))) continue;
      viewByKey.set(key, view);
      claimed.add(view.id);
    }
  }
  return { viewByKey, claimed };
}

export function viewsForCall(
  call: ToolCallItem,
  viewByKey: ReadonlyMap<string, SubagentView>,
): Array<SubagentView | null> {
  const tasks = cachedSuggestedTasks(call) ?? [];
  return tasks.map((_, index) => viewByKey.get(suggestionKey(call.tool_use_id, index)) ?? null);
}

export interface FollowUpRun {
  provider: AgentChatProviderKind;
  model: string | null;
  effort: string | null;
}

export function defaultFollowUpRun(input: {
  task: SuggestedTask;
  allowed: readonly AgentChatProviderKind[];
  chatProvider: AgentChatProviderKind | null;
  chatModel: string | null;
  chatEffort: string | null;
  defaultModel: (provider: AgentChatProviderKind) => string | null;
}): FollowUpRun {
  const { task, allowed, chatProvider, chatModel, chatEffort, defaultModel } = input;
  const canRun = (kind: AgentChatProviderKind | null): kind is AgentChatProviderKind =>
    kind != null && allowed.includes(kind);
  const fresh = (provider: AgentChatProviderKind): FollowUpRun => ({
    provider,
    model: defaultModel(provider),
    effort: null,
  });
  if (canRun(task.provider) && task.provider !== chatProvider) return fresh(task.provider);
  if (canRun(chatProvider)) {
    return { provider: chatProvider, model: chatModel ?? defaultModel(chatProvider), effort: chatEffort };
  }
  return fresh(allowed[0] ?? "claude");
}

export function resolveFollowUpEffort(
  model: ChatModelInfo | null,
  effort: string | null,
): string | null {
  if (!model) return effort;
  if (effort && model.effort_levels.includes(effort)) return effort;
  return model.default_effort ?? null;
}

export interface StartedTaskState {
  phase: DelegationPhase;
  provider: AgentChatProviderKind | null;
  model: string | null;
  effort: string | null;
  line: string;
  childThreadId: string | null;
  workspaceId: string | null;
  branch: string | null;
  diff: string | null;
  merged: boolean;
  uncommitted: number;
  live: boolean;
}

const OUTCOME_PHASE: Record<string, DelegationPhase> = {
  running: "starting",
  completed: "done",
  failed: "failed",
  stopped: "stopped",
};

export function startedTaskState(
  row: FollowUpTaskRow | null,
  view: SubagentView | null,
): StartedTaskState | null {
  if (!row && !view) return null;
  const live = view ? delegationRow(null, view) : null;
  const phase: DelegationPhase =
    live?.phase ?? (row ? (OUTCOME_PHASE[row.outcome] ?? "starting") : "starting");
  const line =
    live?.line ??
    (phase === "starting"
      ? "Starting its workspace…"
      : phase === "done"
        ? "Done"
        : phase === "failed"
          ? "Failed"
          : "Stopped");
  const diff =
    row?.additions != null && row.deletions != null
      ? `+${row.additions} −${row.deletions}`
      : null;
  return {
    phase,
    provider: live?.provider ?? providerKindOf(row?.provider ?? null),
    model: live?.model ?? null,
    effort: live?.effort ?? null,
    line,
    childThreadId: row?.child_thread_id ?? live?.childThreadId ?? null,
    workspaceId: row?.workspace_id || null,
    branch: row?.branch ?? null,
    diff,
    merged: row?.merged ?? false,
    uncommitted: row?.uncommitted ?? 0,
    live: isLivePhase(phase),
  };
}

export function mergeableCount(rows: readonly FollowUpTaskRow[]): number {
  return rows.filter((row) => row.outcome === "completed" && !row.merged).length;
}

export function doItHereTurn(task: SuggestedTask): { text: string; displayText: string } {
  return {
    text: `Please do this suggested follow-up task now, here in this chat:\n\n${task.title}\n\n${task.task}`,
    displayText: `Do the suggested task here: ${task.title}`,
  };
}

export function mergeSummary(result: {
  target_branch: string | null;
  merged: Array<{ title: string }>;
  skipped: Array<{ title: string; reason: string }>;
  conflict: { title: string; branch: string; files: string[]; message: string | null } | null;
  stopped?: string | null;
}): { text: string; failed: boolean } {
  const into = result.target_branch ? ` into ${result.target_branch}` : "";
  const n = result.merged.length;
  const merged = n > 0 ? `Merged ${n} branch${n === 1 ? "" : "es"}${into}.` : "";
  if (result.stopped) {
    return { text: [merged, result.stopped].filter(Boolean).join(" "), failed: true };
  }
  if (result.conflict) {
    const { title, branch, files, message } = result.conflict;
    const what = files.length > 0 ? `conflicts in ${files.join(", ")}` : (message ?? "git refused");
    return {
      text: [
        merged,
        `Stopped at “${title}” (${branch}): ${what}. That merge was aborted; resolve it yourself or ask the agent.`,
      ]
        .filter(Boolean)
        .join(" "),
      failed: true,
    };
  }
  const skipped = result.skipped.map((skip) => `“${skip.title}”: ${skip.reason}`).join(" ");
  return {
    text: [merged || "Nothing was merged.", skipped].filter(Boolean).join(" "),
    failed: n === 0,
  };
}
