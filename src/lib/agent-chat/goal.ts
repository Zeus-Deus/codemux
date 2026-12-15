import type { ChatThreadState, ChatViewItem, UserMessageItem } from "./types";
import { withTimeFormat } from "@/lib/time-format";

export interface GoalSnapshot {
  text: string;
  setAt: number;
  sourceMessageId: string;
}

export type GoalStatus = "standing" | "interrupted";

export interface ThreadGoal extends GoalSnapshot {
  status: GoalStatus;
}

export type GoalCommand =
  | { kind: "set"; text: string }
  | { kind: "clear" }
  | { kind: "control" };

type GoalFields = Pick<ChatThreadState, "goal" | "goalHistory">;

export const GOAL_CONTROL_WORDS = ["status", "pause", "resume"] as const;
export const GOAL_CLEAR_WORD = "clear";
export type GoalSubcommandWord =
  | (typeof GOAL_CONTROL_WORDS)[number]
  | typeof GOAL_CLEAR_WORD;

const GOAL_COMMAND =/^\/goal(?:\s+([\s\S]*))?$/i;
const CONTROL_ARGS = new Set<string>(["", ...GOAL_CONTROL_WORDS]);

export function parseGoalCommand(text: string): GoalCommand | null {
  const match = GOAL_COMMAND.exec(text.trim());
  if (!match) return null;
  const arg = (match[1] ?? "").trim();
  const word = arg.toLowerCase();
  if (word === GOAL_CLEAR_WORD) return { kind: "clear" };
  if (CONTROL_ARGS.has(word)) return { kind: "control" };
  return { kind: "set", text: arg };
}

export function applyGoalFromUserMessage<S extends GoalFields>(
  state: S,
  item: UserMessageItem,
  now: number,
): S {
  const command = parseGoalCommand(item.text);
  if (!command || command.kind === "control") return state;
  if (state.goal?.sourceMessageId === item.id) return state;
  const goalHistory = state.goal
    ? [...state.goalHistory, state.goal]
    : state.goalHistory;
  if (command.kind === "clear") {
    if (!state.goal) return state;
    return { ...state, goal: null, goalHistory };
  }
  return {
    ...state,
    goal: {
      text: command.text,
      setAt: item.created_at ?? now,
      sourceMessageId: item.id,
    },
    goalHistory,
  };
}

export function goalStateFromMessages(
  messages: readonly ChatViewItem[],
): GoalFields {
  let state: GoalFields = { goal: null, goalHistory: [] };
  for (const m of messages) {
    if (m.kind !== "user_message" || m.queued) continue;
    state = applyGoalFromUserMessage(state, m, m.created_at ?? 0);
  }
  return state;
}

export function remapGoalSource(
  goal: GoalSnapshot | null,
  replayed: readonly ChatViewItem[],
  adopted: readonly ChatViewItem[],
): GoalSnapshot | null {
  if (!goal || replayed === adopted) return goal;
  const index = replayed.findIndex((m) => m.id === goal.sourceMessageId);
  const id = index >= 0 ? adopted[index]?.id : undefined;
  return id && id !== goal.sourceMessageId
    ? { ...goal, sourceMessageId: id }
    : goal;
}

export function resolveThreadGoal(
  goal: GoalSnapshot | null,
  interrupted: boolean,
): ThreadGoal | null {
  if (!goal) return null;
  return { ...goal, status: interrupted ? "interrupted" : "standing" };
}

export function formatGoalAge(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatClockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString(
    [],
    withTimeFormat({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
  );
}

export interface GoalLastActivity {
  at: number | null;
  itemId: string | null;
  turnId: string | null;
  snippet: string | null;
}

const SNIPPET_MAX = 48;

export function goalLastActivity(
  messages: readonly ChatViewItem[],
): GoalLastActivity | null {
  let at: number | null = null;
  let assistant: Extract<ChatViewItem, { kind: "assistant_message" }> | null =
    null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (at === null) at = itemTime(m);
    if (!assistant && m.kind === "assistant_message" && m.text.trim()) {
      assistant = m;
    }
    if (at !== null && assistant) break;
  }
  if (at === null && !assistant) return null;
  return {
    at,
    itemId: assistant?.id ?? null,
    turnId: assistant?.turn_id ?? null,
    snippet: assistant ? activitySnippet(assistant.text) : null,
  };
}

function itemTime(m: ChatViewItem): number | null {
  const stamped = m as {
    completed_at?: number;
    created_at?: number;
    started_at?: number;
  };
  return stamped.completed_at ?? stamped.created_at ?? stamped.started_at ?? null;
}

function activitySnippet(text: string): string | null {
  const plain = text.replace(/[`*_#>]/g, "").replace(/\s+/g, " ").trim();
  const sentence = (plain.split(/(?<=[.!?])\s/)[0] ?? "").replace(/[.!?]$/, "");
  if (!sentence) return null;
  return sentence.length > SNIPPET_MAX
    ? `${sentence.slice(0, SNIPPET_MAX - 1).trimEnd()}…`
    : sentence;
}
