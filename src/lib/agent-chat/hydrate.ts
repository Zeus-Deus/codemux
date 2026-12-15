import { messageProvenance } from "./message-provenance";
import type { ProviderRuntimeEvent } from "@/tauri/events";
import type { AgentChatProviderKind } from "@/tauri/types";

import { providerRequestsSurviveSessionRestart } from "./capability-defaults";
import {
  applyEvent,
  createEmptyThreadState,
} from "./reducer";
import { interruptRunningSubagents, replaceTranscriptItem } from "./subagents";
import type { ChatThreadState, ChatViewItem } from "./types";

/**
 * Synthetic envelope written by the backend to record user turns.
 * Providers never echo user messages back on the event stream, so they
 * are persisted under this tag to keep everything that affects the
 * rendered transcript inside one ordered list.
 *
 * It is no longer replay-only: the backend also fans the freshly-written
 * row out to every client attached to the thread, under this exact shape,
 * so a second viewer sees the turn live AND advances its cursor over the
 * row. That is why the tag now lives in the `ProviderRuntimeEvent` union
 * (`src/tauri/events.ts`) with one reducer case serving both paths, and
 * this alias just names the variant for the replay code.
 */
export type UserMessageEnvelope = Extract<
  ProviderRuntimeEvent,
  { type: "user_message" }
>;

export type ReplayPayload = ProviderRuntimeEvent;

/** Parsed history row with the SQLite insertion time that owned it. The
 *  timestamp is optional for compatibility with older callers/tests. */
export interface TimedReplayPayload {
  event: ReplayPayload;
  createdAtMs?: number;
  persistedId?: number;
}

const STALE_REQUEST_MESSAGE =
  "This request expired when the provider session restarted. Continue to have the agent repeat it.";

export const MAX_WARM_TAIL_ROWS = 2_000;

export interface ReplayOptions {
  runLive?: boolean;
  provider?: AgentChatProviderKind | null;
}

export function replayPayloads(
  payloads: string[],
  opts?: ReplayOptions,
): ChatThreadState {
  return replayParsed(parseReplayPayloads(payloads), opts);
}

/**
 * {@link replayPayloads} over already-parsed rows. The cursor hydrate
 * path parses each payload exactly once and then feeds both the fold and
 * the tail heuristics from the same array — the old code re-parsed every
 * row up to four times per mount.
 */
export function replayParsed(
  parsed: ReplayPayload[],
  opts?: ReplayOptions,
): ChatThreadState {
  return replayTimed(
    parsed.map((event) => ({ event })),
    opts,
  );
}

export function replayTimed(
  timed: TimedReplayPayload[],
  opts?: ReplayOptions,
): ChatThreadState {
  const parsed = timed.map((row) => row.event);
  const state = foldReplayPayloads(createEmptyThreadState(), timed, opts?.provider);
  return finalizeReplay(state, parsed, opts, false, false, settleClock(timed));
}

function settleClock(timed: readonly TimedReplayPayload[]): number {
  for (let i = timed.length - 1; i >= 0; i--) {
    const at = timed[i].createdAtMs;
    if (at != null) return at;
  }
  return Date.now();
}

export function applyReplayTail(
  base: ChatThreadState,
  parsed: ReplayPayload[],
  opts: ReplayOptions & { previousUnsettled: boolean },
): ChatThreadState {
  return applyTimedReplayTail(
    base,
    parsed.map((event) => ({ event })),
    opts,
  );
}

export function applyTimedReplayTail(
  base: ChatThreadState,
  timed: TimedReplayPayload[],
  opts: ReplayOptions & { previousUnsettled: boolean },
): ChatThreadState {
  const parsed = timed.map((row) => row.event);
  const merged = foldReplayPayloads(base, timed, opts.provider);
  return finalizeReplay(
    merged,
    parsed,
    opts,
    opts.previousUnsettled,
    opts.runLive ?? false,
    settleClock(timed),
  );
}

function foldReplayPayloads(
  base: ChatThreadState,
  timed: TimedReplayPayload[],
  provider?: AgentChatProviderKind | null,
): ChatThreadState {
  let state = base;
  let segmentProvider = base.contextUsage?.provider ?? provider;
  let nextSwitchIndex = 0;
  for (let index = 0; index < timed.length; index++) {
    const row = timed[index];
    let event = row.event;
    if (event.type === "provider_switched") {
      segmentProvider = event.to_provider;
    }
    if (event.type === "context_usage_updated" && event.usage.provider == null) {
      nextSwitchIndex = Math.max(nextSwitchIndex, index + 1);
      while (
        nextSwitchIndex < timed.length &&
        timed[nextSwitchIndex].event.type !== "provider_switched"
      ) {
        nextSwitchIndex++;
      }
      const nextSwitch = timed[nextSwitchIndex]?.event;
      const owner = nextSwitch?.type === "provider_switched"
        ? nextSwitch.from_provider
        : segmentProvider;
      if (owner && owner !== "antigravity") {
        event = { ...event, usage: { ...event.usage, provider: owner } };
      }
    }
    const previous = state;
    state = applyEvent(
      state,
      event,
      row.createdAtMs == null ? undefined : () => row.createdAtMs!,
    );
    if (row.persistedId != null) {
      state = stampSearchSourceId(previous, state, event, row.persistedId);
    }
  }
  return state;
}

export function stampSearchSourceId<T extends ChatThreadState>(
  previous: ChatThreadState,
  next: T,
  event: ReplayPayload,
  persistedId: number,
): T {
  let targetIndex = -1;
  if (event.type === "user_message") {
    for (let i = next.messages.length - 1; i >= 0; i--) {
      const item = next.messages[i];
      if (
        item.kind === "user_message" &&
        (event.message_id
          ? item.message_id === event.message_id
          : event.client_nonce
          ? item.clientNonce === event.client_nonce
          : item.text === event.text &&
            (i >= previous.messages.length || previous.messages[i] !== item))
      ) {
        targetIndex = i;
        break;
      }
    }
  } else if (
    event.type === "item_completed" &&
    !event.subagent_id &&
    event.item.kind === "assistant_text"
  ) {
    for (let i = next.messages.length - 1; i >= 0; i--) {
      const item = next.messages[i];
      if (
        item.kind === "assistant_message" &&
        item.turn_id === event.turn_id &&
        item.text === event.item.text
      ) {
        targetIndex = i;
        break;
      }
    }
  }
  if (event.type === "questions_asked") {
    targetIndex = next.messages.findIndex(
      (item) =>
        item.kind === "async_question" &&
        item.question.id === event.question.id,
    );
  } else if (
    event.type === "question_resolved" &&
    event.resolution.status === "answered"
  ) {
    const nonce = event.resolution.submission_id;
    targetIndex = next.messages.findIndex(
      (item) => item.kind === "user_message" && item.clientNonce === nonce,
    );
  }
  if (targetIndex < 0) return next;
  const target = next.messages[targetIndex];
  if (
    (target.kind !== "user_message" &&
      target.kind !== "assistant_message" &&
      target.kind !== "async_question") ||
    target.source_event_id === persistedId
  ) {
    return next;
  }
  return {
    ...next,
    messages: replaceTranscriptItem(next.messages, targetIndex, {
      ...target,
      source_event_id: persistedId,
    }),
  };
}

function finalizeReplay(
  input: ChatThreadState,
  parsed: ReplayPayload[],
  opts: ReplayOptions | undefined,
  previousUnsettled: boolean,
  skipSettlePasses: boolean,
  settledAt: number,
): ChatThreadState {
  const runLive = opts?.runLive ?? false;
  const requestsSurvive = providerRequestsSurviveSessionRestart(opts?.provider);
  const expireOrphanRequests = !runLive && !requestsSurvive;
  let state = input;

  if (expireOrphanRequests) {
    for (const requestId of [...state.pendingRequestIds]) {
      state = applyEvent(state, {
        type: "request_response_failed",
        thread_id: "",
        request_id: requestId,
        reason: "stale_provider_callback",
        message: STALE_REQUEST_MESSAGE,
      });
    }
  }
  const hasStreamingReasoning =
    !skipSettlePasses &&
    state.messages.some((m) => m.kind === "reasoning" && m.streaming);
  let messages: ChatViewItem[] = hasStreamingReasoning
    ? state.messages.map((m) =>
        m.kind === "reasoning" && m.streaming ? { ...m, streaming: false } : m,
      )
    : state.messages;

  messages = settleCutOffToolCalls(messages, runLive, settledAt);
  if (!skipSettlePasses) {
    messages = interruptRunningSubagents(messages, settledAt);
    messages = messages.map((m) =>
      m.kind === "workflow_run" && m.status === "running"
        ? { ...m, status: "stopped" as const }
        : m,
    );
  }

  const turnUnsettled = lastTurnUnsettled(parsed, previousUnsettled);

  return {
    ...state,
    messages,
    streaming: runLive,
    compacting: runLive && state.compacting,
    pendingRequestIds: expireOrphanRequests ? [] : state.pendingRequestIds,
    interrupted: runLive ? false : state.interrupted || turnUnsettled,
    turnUnsettled,
    stalled: null,
  };
}

function isParentOutput(m: ChatViewItem): m is Extract<
  ChatViewItem,
  { kind: "assistant_message" | "reasoning" | "tool_call" | "turn_ended" }
> {
  return (
    m.kind === "assistant_message" ||
    m.kind === "reasoning" ||
    m.kind === "tool_call" ||
    m.kind === "turn_ended"
  );
}

function settleCutOffToolCalls(
  messages: ChatViewItem[],
  runLive: boolean,
  settledAt: number,
): ChatViewItem[] {
  let next = messages;
  const laterTurns = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.kind === "tool_call" && m.status === "running") {
      const turn = m.turn_id ?? "";
      const superseded = [...laterTurns].some((t) => t !== turn);
      if (!runLive || superseded) {
        if (next === messages) next = messages.slice();
        next[i] = { ...m, status: "unconfirmed", completed_at: settledAt };
      }
    }
    if (isParentOutput(m) && m.turn_id) laterTurns.add(m.turn_id);
  }
  return next;
}

export function lastTurnUnsettled(
  parsed: ReplayPayload[],
  previous = false,
): boolean {
  let unsettled = previous;
  const completed = new Set(
    parsed.filter((r) => r.type === "turn_completed").map((r) => r.turn_id),
  );
  for (const row of parsed) {
    if (
      row.type === "question_resolved" &&
      row.resolution.status === "answered" &&
      row.resolution.delivery.kind === "new_turn" &&
      !completed.has(row.resolution.delivery.turn_id)
    )
      unsettled = true;
    if (row.type === "user_message" && !row.steered_turn_id) unsettled = true;
    else if (row.type === "turn_completed") unsettled = false;
  }
  return unsettled;
}

export function parseReplayPayloads(payloads: string[]): ReplayPayload[] {
  const parsed: ReplayPayload[] = [];
  for (const raw of payloads) {
    const row = parsePayload(raw);
    if (row) parsed.push(row);
  }
  return parsed;
}

export function parseTimedReplayPayloads(
  rows: ReadonlyArray<{ id?: number; payload: string; created_at_ms?: number }>,
): TimedReplayPayload[] {
  const parsed: TimedReplayPayload[] = [];
  for (const source of rows) {
    const event = parsePayload(source.payload);
    if (!event) continue;
    const createdAtMs = source.created_at_ms;
    parsed.push({
      event,
      ...(typeof source.id === "number" && Number.isFinite(source.id)
        ? { persistedId: source.id }
        : {}),
      ...(typeof createdAtMs === "number" && Number.isFinite(createdAtMs)
        ? { createdAtMs }
        : {}),
    });
  }
  return parsed;
}

function parsePayload(raw: string): ReplayPayload | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !value ||
    typeof value !== "object" ||
    typeof (value as { type?: unknown }).type !== "string"
  ) {
    return null;
  }
  const type = (value as { type: string }).type;
  if (type === "user_message") {
    const text = (value as { text?: unknown }).text;
    if (typeof text !== "string") return null;
    const rawImages = (value as { images?: unknown }).images;
    const images = Array.isArray(rawImages)
      ? rawImages.flatMap((entry) => {
          if (!entry || typeof entry !== "object") return [];
          const path = (entry as { path?: unknown }).path;
          if (typeof path !== "string") return [];
          const mediaType = (entry as { media_type?: unknown }).media_type;
          return [
            {
              path,
              media_type: typeof mediaType === "string" ? mediaType : undefined,
            },
          ];
        })
      : undefined;
    const nonce = (value as { client_nonce?: unknown }).client_nonce;
    const steeredTurnId = (value as { steered_turn_id?: unknown }).steered_turn_id;
    return {
      ...messageProvenance(value as UserMessageEnvelope),
      input_intent: !(value as UserMessageEnvelope).input_intent && typeof steeredTurnId === "string" && steeredTurnId ? "steer" : messageProvenance(value as UserMessageEnvelope).input_intent,
      type: "user_message",
      thread_id: (value as { thread_id?: string }).thread_id ?? "",
      text,
      images,
      client_nonce: typeof nonce === "string" && nonce ? nonce : undefined,
      steered_turn_id: typeof steeredTurnId === "string" && steeredTurnId ? steeredTurnId : undefined,
    };
  }
  return value as ProviderRuntimeEvent;
}
