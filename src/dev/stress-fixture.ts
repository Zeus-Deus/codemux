export interface StressFixture {
  workspaces: number;
  chatEvents: number;
  payloadMb: number;
  deltasPerSec: number;
}

export const STRESS_PRESETS: Record<string, StressFixture> = {
  small: { workspaces: 8, chatEvents: 50, payloadMb: 1, deltasPerSec: 20 },
  medium: { workspaces: 30, chatEvents: 1_000, payloadMb: 5, deltasPerSec: 50 },
  large: { workspaces: 270, chatEvents: 5_000, payloadMb: 15, deltasPerSec: 100 },
  xl: { workspaces: 300, chatEvents: 5_000, payloadMb: 15, deltasPerSec: 100 },
};

export const STRESS_THREAD_PREFIX = "thread-stress-";

const STORAGE_KEY = "codemux:fixture";

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function normalize(spec: Partial<StressFixture>): StressFixture {
  const base = STRESS_PRESETS.medium;
  return {
    workspaces: clamp(spec.workspaces ?? base.workspaces, 1, 300),
    chatEvents: clamp(spec.chatEvents ?? base.chatEvents, 50, 5_000),
    payloadMb: clamp(spec.payloadMb ?? base.payloadMb, 0, 64),
    deltasPerSec: clamp(spec.deltasPerSec ?? base.deltasPerSec, 0, 500),
  };
}

function readRawSpec(): string | null {
  try {
    const param = new URLSearchParams(location.search).get("fixture");
    if (param) return param;
  } catch {
    /* no location (non-browser host) */
  }
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export function parseStressFixture(raw: string | null): StressFixture | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const preset = STRESS_PRESETS[trimmed.toLowerCase()];
  if (preset) return { ...preset };
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<StressFixture>;
    if (!parsed || typeof parsed !== "object") return null;
    return normalize(parsed);
  } catch {
    return null;
  }
}

let resolved: StressFixture | null | undefined;

export function getStressFixture(): StressFixture | null {
  if (resolved === undefined) resolved = parseStressFixture(readRawSpec());
  return resolved;
}

const EVENTS_PER_TURN = 5;

const TOOL_RESULT_LINES = [
  "  const distance = el.scrollHeight - el.scrollTop - el.clientHeight;",
  "  if (distance <= PIN_THRESHOLD_PX) anchorToTail();",
  "export function reuseTranscriptSlots(prev: Slot[], next: Slot[]): Slot[] {",
  "    // slot identity is preserved so memoized rows keep their fibers",
  "  return next.map((slot, i) => (equalSlot(prev[i], slot) ? prev[i] : slot));",
  "}",
];

function syntheticToolOutput(bytes: number, seed: number): string {
  if (bytes <= 0) return "";
  const parts: string[] = [];
  let size = 0;
  let line = seed;
  while (size < bytes) {
    const text = `${String(line).padStart(5, " ")}\t${TOOL_RESULT_LINES[line % TOOL_RESULT_LINES.length]}`;
    parts.push(text);
    size += text.length + 1;
    line += 1;
  }
  return parts.join("\n");
}

export const STRESS_TRANSCRIPT_CACHE_CAPACITY = 3;
const transcriptCache = new Map<string, string[]>();

export function stressChatTranscript(threadId: string, fixture: StressFixture): string[] {
  const cached = transcriptCache.get(threadId);
  if (cached) {
    transcriptCache.delete(threadId);
    transcriptCache.set(threadId, cached);
    return cached;
  }

  const turns = Math.max(1, Math.ceil(fixture.chatEvents / EVENTS_PER_TURN));
  const totalPayloadBytes = fixture.payloadMb * 1024 * 1024;
  const bytesPerResult = Math.floor(totalPayloadBytes / turns);

  const out: string[] = [];
  const push = (envelope: unknown) => out.push(JSON.stringify(envelope));

  for (let i = 0; i < turns && out.length < fixture.chatEvents; i += 1) {
    const turnId = `${threadId}-turn-${i + 1}`;
    const toolUseId = `${threadId}-tu-${i + 1}`;
    push({
      type: "user_message",
      thread_id: threadId,
      text: `Turn ${i + 1}: trace the render path for the transcript window.`,
    });
    push({
      type: "item_completed",
      thread_id: threadId,
      turn_id: turnId,
      item: {
        kind: "tool_use",
        tool_name: "Read",
        input: { file_path: `/src/components/chat/generated-${i}.ts` },
        tool_use_id: toolUseId,
      },
    });
    push({
      type: "item_completed",
      thread_id: threadId,
      turn_id: turnId,
      item: {
        kind: "tool_result",
        tool_use_id: toolUseId,
        content: syntheticToolOutput(bytesPerResult, i),
        is_error: false,
      },
    });
    push({
      type: "item_completed",
      thread_id: threadId,
      turn_id: turnId,
      item: {
        kind: "assistant_text",
        text: `(${i + 1}/${turns}) The window mounts only the rows intersecting the viewport; the rest stay measured but unmounted.`,
      },
    });
    push({
      type: "turn_completed",
      thread_id: threadId,
      turn_id: turnId,
      status: { kind: "success" },
      usage: null,
    });
  }

  const trimmed = out.slice(0, fixture.chatEvents);
  transcriptCache.set(threadId, trimmed);
  while (transcriptCache.size > STRESS_TRANSCRIPT_CACHE_CAPACITY) {
    const oldest = transcriptCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    transcriptCache.delete(oldest);
  }
  return trimmed;
}
