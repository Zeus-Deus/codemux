/**
 * Interaction tracing for GUI responsiveness measurements.
 *
 * One trace per user interaction carries an id from the click through every
 * hand-off (IPC, snapshot delivery, Zustand commit, React mount, paint) so a
 * slow workspace switch is attributable to a named phase instead of a guess.
 *
 * Constraints this module is written to:
 *   - No React state and no store writes. Marking must never cause a render,
 *     otherwise the harness changes the thing it measures.
 *   - Off by default in production: a single boolean check short-circuits
 *     every entry point, so a disabled build pays one predictable branch.
 *   - Privacy-safe export: durations, phase names and counts only. Workspace
 *     ids are held in memory purely to match a mark to its trace and are
 *     never written into a trace record, a log line or the diagnostics blob.
 */

import { getCachedWebglProbe } from "@/components/terminal/webgl-renderer-probe";
import { isLinuxWebKitGtk } from "@/lib/webkit";

export type InteractionKind = "workspace-switch";

export type InteractionPhase =
  | "click"
  | "invoke-start"
  | "invoke-returned"
  | "snapshot-received"
  | "state-committed"
  | "pane-mounted"
  | "pane-content-ready"
  | "pane-interactive"
  | "painted";

export type StartupPhase =
  | "module-loaded"
  | "runtime-shim-ready"
  | "react-mounted"
  | "local-session-start"
  | "local-session-ready"
  | "initial-snapshot-ready"
  | "shell-ready"
  | "shell-first-paint"
  | "active-pane-ready"
  | "remote-session-start"
  | "remote-session-ready"
  | "first-paint";

export type TraceMeta = Record<string, number | boolean>;

export interface TraceMark {
  phase: InteractionPhase;
  atMs: number;
  meta?: TraceMeta;
}

export interface SubMeasure {
  name: string;
  ms: number;
}

export interface LongTaskRecord {
  entryType: string;
  startMs: number;
  durationMs: number;
}

export interface CompletedTrace {
  id: number;
  kind: InteractionKind;
  totalMs: number;
  abandoned: boolean;
  complete: boolean;
  marks: TraceMark[];
  spans: Record<string, number>;
  subMeasures: SubMeasure[];
  longTasks: LongTaskRecord[];
}

export interface PhaseStats {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface KindSummary {
  kind: InteractionKind;
  count: number;
  abandoned: number;
  incomplete: number;
  failureRate: number;
  total: PhaseStats;
  spans: Record<string, PhaseStats>;
  longTasksPerTrace: PhaseStats;
}

interface SpanDef {
  label: string;
  from: InteractionPhase;
  to: InteractionPhase;
}

/**
 * The invoke and state-event paths are parallel arms from the same origin.
 * Tauri can emit the confirming snapshot before the invoke promise resolves,
 * so subtracting invoke-returned from snapshot-received creates a fictitious
 * negative "delivery" duration. Likewise, optimistic React mounting can
 * precede the backend commit. Every span below therefore uses a causal origin
 * that is guaranteed to precede its destination; the arms deliberately do not
 * add up to total interaction time.
 */
const SPAN_DEFS: Record<InteractionKind, SpanDef[]> = {
  "workspace-switch": [
    { label: "invoke", from: "invoke-start", to: "invoke-returned" },
    { label: "state-event", from: "invoke-start", to: "snapshot-received" },
    { label: "commit", from: "snapshot-received", to: "state-committed" },
    { label: "mount", from: "click", to: "pane-mounted" },
    { label: "paint", from: "click", to: "painted" },
    { label: "content-ready", from: "click", to: "pane-content-ready" },
    { label: "interactive", from: "click", to: "pane-interactive" },
  ],
};

const REQUIRED_PHASES: Record<InteractionKind, InteractionPhase[]> = {
  "workspace-switch": [
    "click",
    "invoke-start",
    "invoke-returned",
    "snapshot-received",
    "state-committed",
    "pane-mounted",
    "pane-content-ready",
    "pane-interactive",
    "painted",
  ],
};

const FINAL_PHASE: Record<InteractionKind, InteractionPhase> = {
  "workspace-switch": "pane-mounted",
};

const CLOSING_PHASE: Record<InteractionKind, InteractionPhase> = {
  "workspace-switch": "state-committed",
};

const RING_CAPACITY = 100;
const SUMMARY_RING_CAPACITY = 512;
const ABANDON_TIMEOUT_MS = 10_000;
const POST_PAINT_GRACE_MS = 3_000;
const LONGTASK_LOOKBACK_MS = 1_000;
const STORAGE_KEY = "codemux:perf-trace";

export interface StartupMark {
  phase: StartupPhase;
  atMs: number;
  meta?: TraceMeta;
}

const startupStartedAt =
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? 0
    : now();
const startupMarks: StartupMark[] = [
  { phase: "module-loaded", atMs: roundMs(now() - startupStartedAt) },
];

interface OpenTrace {
  id: number;
  kind: InteractionKind;
  target: string | null;
  startedAt: number;
  marks: TraceMark[];
  subMeasures: SubMeasure[];
  longTasks: LongTaskRecord[];
  timeoutHandle: ReturnType<typeof setTimeout> | null;
  finalizing: boolean;
  graceHandle: ReturnType<typeof setTimeout> | null;
}

const openTraces = new Map<number, OpenTrace>();
const ring: CompletedTrace[] = [];
const summaryRing: CompletedTrace[] = [];
const ringEndedAt: number[] = [];
const ringStartedAt: number[] = [];
let nextId = 0;
let completedTraceCount = 0;

function now(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

function readStorageFlag(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function detectEnabled(): boolean {
  if (readStorageFlag()) return true;
  return import.meta.env.DEV === true;
}

let traceEnabled = detectEnabled();
let consoleEnabled = true;

export function isInteractionTraceEnabled(): boolean {
  return traceEnabled;
}

export function configureInteractionTrace(options: {
  enabled?: boolean;
  console?: boolean;
} = {}): void {
  traceEnabled = options.enabled ?? detectEnabled();
  if (options.console !== undefined) consoleEnabled = options.console;
  if (!traceEnabled) {
    for (const trace of openTraces.values()) {
      if (trace.timeoutHandle) clearTimeout(trace.timeoutHandle);
      if (trace.graceHandle) clearTimeout(trace.graceHandle);
    }
    openTraces.clear();
    stopObservers();
  }
}

const OBSERVED_ENTRY_TYPES = ["longtask", "long-animation-frame"] as const;
let observers: PerformanceObserver[] | null = null;

/** WebKitGTK may advertise neither entry type; `supportedEntryTypes` itself
 *  is absent on older engines, hence the two guards. */
function observableEntryTypes(): string[] {
  if (typeof PerformanceObserver === "undefined") return [];
  const supported = (PerformanceObserver as { supportedEntryTypes?: readonly string[] })
    .supportedEntryTypes;
  if (!Array.isArray(supported)) return [];
  return OBSERVED_ENTRY_TYPES.filter((type) => supported.includes(type));
}

function startObservers(): void {
  if (observers) return;
  observers = [];
  for (const type of observableEntryTypes()) {
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          attributeLongEntry(type, entry.startTime, entry.duration);
        }
      });
      observer.observe({ type, buffered: false });
      observers.push(observer);
    } catch {
      // Advertised in `supportedEntryTypes` but not observable in this
      // context — treat as unavailable rather than failing the interaction.
    }
  }
}

function stopObservers(): void {
  if (!observers) return;
  for (const observer of observers) {
    try {
      observer.disconnect();
    } catch {
      /* already torn down */
    }
  }
  observers = null;
}

function attributeLongEntry(entryType: string, startTime: number, duration: number): void {
  const endTime = startTime + duration;
  let attributed = false;
  for (const trace of openTraces.values()) {
    if (endTime < trace.startedAt) continue;
    trace.longTasks.push({
      entryType,
      startMs: roundMs(startTime - trace.startedAt),
      durationMs: roundMs(duration),
    });
    attributed = true;
  }
  if (attributed) return;
  const cutoff = now() - LONGTASK_LOOKBACK_MS;
  for (let i = ring.length - 1; i >= 0; i -= 1) {
    if (ringEndedAt[i] < cutoff) break;
    if (startTime < ringEndedAt[i] && endTime > ringStartedAt[i]) {
      ring[i].longTasks.push({
        entryType,
        startMs: roundMs(startTime - ringStartedAt[i]),
        durationMs: roundMs(duration),
      });
      return;
    }
  }
}

function userTimingName(trace: OpenTrace, phase: string): string {
  return `codemux/${trace.kind}#${trace.id}/${phase}`;
}

function emitUserTimingMark(trace: OpenTrace, phase: string): void {
  if (typeof performance === "undefined" || typeof performance.mark !== "function") return;
  try {
    performance.mark(userTimingName(trace, phase));
  } catch {
    /* User Timing unavailable or buffer full */
  }
}

function emitUserTimingMeasures(trace: OpenTrace, spans: Record<string, number>): void {
  if (typeof performance === "undefined" || typeof performance.measure !== "function") return;
  for (const def of SPAN_DEFS[trace.kind]) {
    if (spans[def.label] === undefined) continue;
    try {
      performance.measure(
        `codemux/${trace.kind}#${trace.id}/${def.label}`,
        userTimingName(trace, def.from),
        userTimingName(trace, def.to),
      );
    } catch {
      /* one of the marks was never stamped */
    }
  }
}

export const NO_INTERACTION = 0;

export function beginInteraction(
  kind: InteractionKind,
  options: { target?: string; meta?: TraceMeta } = {},
): number {
  if (!traceEnabled) return NO_INTERACTION;
  nextId += 1;
  const trace: OpenTrace = {
    id: nextId,
    kind,
    target: options.target ?? null,
    startedAt: now(),
    marks: [],
    subMeasures: [],
    longTasks: [],
    timeoutHandle: null,
    finalizing: false,
    graceHandle: null,
  };
  openTraces.set(trace.id, trace);
  startObservers();
  trace.timeoutHandle = setTimeout(() => completeTrace(trace, true), ABANDON_TIMEOUT_MS);
  if (options.meta) recordMark(trace, "click", options.meta);
  return trace.id;
}

export function mark(
  interactionId: number,
  phase: InteractionPhase,
  meta?: TraceMeta,
): void {
  if (!traceEnabled || interactionId === NO_INTERACTION) return;
  const trace = openTraces.get(interactionId);
  if (!trace) return;
  recordMark(trace, phase, meta);
}

export function markOpenInteraction(
  phase: InteractionPhase,
  options: { kind?: InteractionKind; target?: string; meta?: TraceMeta } = {},
): void {
  if (!traceEnabled || openTraces.size === 0) return;
  const trace = findOpenTrace(options);
  if (!trace) return;
  recordMark(trace, phase, options.meta);
}

export type PaneTraceKind = "terminal" | "browser" | "agent-chat" | "editor" | "diff" | "empty";

const PANE_KIND_CODE: Record<PaneTraceKind, number> = {
  terminal: 1,
  browser: 2,
  "agent-chat": 3,
  editor: 4,
  diff: 5,
  empty: 6,
};

export function markPaneContentReady(
  paneKind: PaneTraceKind,
  options: { target?: string } = {},
): void {
  markOpenInteraction("pane-content-ready", {
    target: options.target,
    meta: { paneKind: PANE_KIND_CODE[paneKind] },
  });
}

export function markPaneInteractive(
  paneKind: PaneTraceKind,
  options: { target?: string } = {},
): void {
  markOpenInteraction("pane-interactive", {
    target: options.target,
    meta: { paneKind: PANE_KIND_CODE[paneKind] },
  });
}

export function markPaneReady(
  paneKind: PaneTraceKind,
  options: { target?: string } = {},
): void {
  markStartup("active-pane-ready", {
    paneKind: PANE_KIND_CODE[paneKind],
  });
  markPaneContentReady(paneKind, options);
  markPaneInteractive(paneKind, options);
}

function findOpenTrace(options: { kind?: InteractionKind; target?: string }): OpenTrace | null {
  let found: OpenTrace | null = null;
  for (const trace of openTraces.values()) {
    if (options.kind && trace.kind !== options.kind) continue;
    if (options.target !== undefined && trace.target !== null && trace.target !== options.target) {
      continue;
    }
    found = trace;
  }
  return found;
}

function hasMark(trace: OpenTrace, phase: InteractionPhase): boolean {
  for (const existing of trace.marks) {
    if (existing.phase === phase) return true;
  }
  return false;
}

function recordMark(trace: OpenTrace, phase: InteractionPhase, meta?: TraceMeta): void {
  if (hasMark(trace, phase)) return;
  trace.marks.push({ phase, atMs: roundMs(now() - trace.startedAt), meta });
  emitUserTimingMark(trace, phase);
  if (!trace.finalizing && phase === FINAL_PHASE[trace.kind]) {
    trace.finalizing = true;
    doubleRaf(() => {
      if (!openTraces.has(trace.id)) return;
      recordMark(trace, "painted");
    });
    return;
  }
  if (
    phase === "painted" ||
    phase === "invoke-returned" ||
    phase === "pane-content-ready" ||
    phase === "pane-interactive" ||
    phase === CLOSING_PHASE[trace.kind]
  ) {
    settleTrace(trace);
  }
}

function settleTrace(trace: OpenTrace): void {
  if (!hasMark(trace, "painted")) return;
  if (
    hasMark(trace, CLOSING_PHASE[trace.kind]) &&
    (!hasMark(trace, "invoke-start") || hasMark(trace, "invoke-returned")) &&
    hasMark(trace, "pane-content-ready") &&
    hasMark(trace, "pane-interactive")
  ) {
    completeTrace(trace, false);
    return;
  }
  trace.graceHandle ??= setTimeout(() => completeTrace(trace, false), POST_PAINT_GRACE_MS);
}

function doubleRaf(fn: () => void): void {
  const raf =
    typeof requestAnimationFrame === "function"
      ? requestAnimationFrame
      : (cb: FrameRequestCallback) => setTimeout(() => cb(now()), 0) as unknown as number;
  raf(() => {
    raf(() => fn());
  });
}

export function abandonInteraction(interactionId: number): void {
  if (!traceEnabled || interactionId === NO_INTERACTION) return;
  const trace = openTraces.get(interactionId);
  if (trace) completeTrace(trace, true);
}

function computeSpans(trace: OpenTrace): Record<string, number> {
  const at = new Map<InteractionPhase, number>();
  for (const m of trace.marks) at.set(m.phase, m.atMs);
  const spans: Record<string, number> = {};
  for (const def of SPAN_DEFS[trace.kind]) {
    const from = at.get(def.from);
    const to = at.get(def.to);
    if (from === undefined || to === undefined) continue;
    if (to < from) continue;
    spans[def.label] = roundMs(to - from);
  }
  return spans;
}

function completeTrace(trace: OpenTrace, abandoned: boolean): void {
  if (!openTraces.delete(trace.id)) return;
  if (trace.timeoutHandle) {
    clearTimeout(trace.timeoutHandle);
    trace.timeoutHandle = null;
  }
  if (trace.graceHandle) {
    clearTimeout(trace.graceHandle);
    trace.graceHandle = null;
  }
  const endedAt = now();
  const spans = computeSpans(trace);
  const completed: CompletedTrace = {
    id: trace.id,
    kind: trace.kind,
    totalMs: roundMs(endedAt - trace.startedAt),
    abandoned,
    complete:
      !abandoned &&
      REQUIRED_PHASES[trace.kind].every((phase) => hasMark(trace, phase)) &&
      SPAN_DEFS[trace.kind].every((definition) => spans[definition.label] !== undefined),
    marks: trace.marks,
    spans,
    subMeasures: trace.subMeasures,
    longTasks: trace.longTasks,
  };
  ring.push(completed);
  summaryRing.push(completed);
  completedTraceCount += 1;
  ringEndedAt.push(endedAt);
  ringStartedAt.push(trace.startedAt);
  while (ring.length > RING_CAPACITY) {
    ring.shift();
    ringEndedAt.shift();
    ringStartedAt.shift();
  }
  while (summaryRing.length > SUMMARY_RING_CAPACITY) summaryRing.shift();
  emitUserTimingMeasures(trace, spans);
  if (openTraces.size === 0) stopObservers();
  if (consoleEnabled) logSummary(completed);
}

function logSummary(trace: CompletedTrace): void {
  const parts = [`total=${Math.round(trace.totalMs)}ms`];
  for (const def of SPAN_DEFS[trace.kind]) {
    const value = trace.spans[def.label];
    if (value === undefined) continue;
    parts.push(`${def.label}=${Math.round(value)}ms`);
  }
  const bySubMeasure = new Map<string, number>();
  for (const sub of trace.subMeasures) {
    bySubMeasure.set(sub.name, (bySubMeasure.get(sub.name) ?? 0) + sub.ms);
  }
  for (const [name, ms] of bySubMeasure) parts.push(`${name}=${Math.round(ms)}ms`);
  parts.push(`longtasks=${trace.longTasks.length}`);
  if (trace.abandoned) parts.push("abandoned=1");
  // eslint-disable-next-line no-console
  console.info(`[codemux::perf] ${trace.kind} ${parts.join(" ")}`);
}

export function startSubMeasure(): number | null {
  return traceEnabled ? now() : null;
}

export function endSubMeasure(
  name: string,
  startedAt: number | null,
  options: { kind?: InteractionKind; target?: string } = {},
): void {
  if (!traceEnabled || startedAt === null) return;
  const trace = findOpenTrace(options);
  if (!trace) return;
  trace.subMeasures.push({ name, ms: roundMs(now() - startedAt) });
}

export function getTraces(): CompletedTrace[] {
  return ring.slice();
}

export function clearTraces(): void {
  ring.length = 0;
  summaryRing.length = 0;
  completedTraceCount = 0;
  ringEndedAt.length = 0;
  ringStartedAt.length = 0;
}

export function markStartup(phase: StartupPhase, meta?: TraceMeta): void {
  if (!traceEnabled || startupMarks.some((mark) => mark.phase === phase)) return;
  startupMarks.push({ phase, atMs: roundMs(now() - startupStartedAt), meta });
}

export function getStartupMarks(): StartupMark[] {
  return startupMarks.map((mark) => ({ ...mark, meta: mark.meta ? { ...mark.meta } : undefined }));
}

export function nearestRankPercentile(values: number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = Math.ceil((percentile / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

function statsOf(values: number[]): PhaseStats {
  return {
    count: values.length,
    p50: roundMs(nearestRankPercentile(values, 50)),
    p95: roundMs(nearestRankPercentile(values, 95)),
    p99: roundMs(nearestRankPercentile(values, 99)),
    max: values.length === 0 ? 0 : roundMs(Math.max(...values)),
  };
}

export function summarizeTraces(traces: CompletedTrace[] = summaryRing): KindSummary[] {
  const byKind = new Map<InteractionKind, CompletedTrace[]>();
  for (const trace of traces) {
    const bucket = byKind.get(trace.kind);
    if (bucket) bucket.push(trace);
    else byKind.set(trace.kind, [trace]);
  }
  const summaries: KindSummary[] = [];
  for (const [kind, bucket] of byKind) {
    const complete = bucket.filter((trace) => trace.complete);
    const spans: Record<string, PhaseStats> = {};
    for (const def of SPAN_DEFS[kind]) {
      const values = complete
        .map((t) => t.spans[def.label])
        .filter((v): v is number => v !== undefined);
      if (values.length > 0) spans[def.label] = statsOf(values);
    }
    summaries.push({
      kind,
      count: bucket.length,
      abandoned: bucket.filter((t) => t.abandoned).length,
      incomplete: bucket.filter((t) => !t.complete).length,
      failureRate:
        bucket.length === 0
          ? 0
          : roundMs(bucket.filter((t) => !t.complete).length / bucket.length),
      total: statsOf(complete.map((t) => t.totalMs)),
      spans,
      longTasksPerTrace: statsOf(complete.map((t) => t.longTasks.length)),
    });
  }
  return summaries;
}

/**
 * Which engine the renderer is actually running on, and what the terminal
 * decided about GPU acceleration.
 *
 * Two of the remaining latency outliers in this plan are engine-shaped rather
 * than code-shaped (WebKitGTK's compositing, a software GL stack), so a trace
 * that arrives without them is unattributable. Everything here is engine or
 * driver identity — no paths, hostnames, workspace ids or payload contents.
 */
export interface RendererDiagnostics {
  userAgent: string;
  webkitVersion: string | null;
  /** WebKit's own release label (`Version/17.4`), which WebKitGTK reports
   *  alongside the fixed 605.1.15 AppleWebKit token. Null when absent. */
  webkitReleaseVersion: string | null;
  /** True when the UA identifies the Linux WebKitGTK webview — the app
   *  webview on Linux, and the engine with the known input-lag history. */
  linuxWebKitGtk: boolean;
  devicePixelRatio: number | null;
  /** The terminal's WebGL verdict for this session, or null when no terminal
   *  pane has mounted yet (the probe runs once, on first use). */
  terminalWebgl: {
    use: boolean;
    reason: string;
    glRenderer: string | null;
  } | null;
}

export function parseRendererInfo(
  userAgent: string,
  devicePixelRatio: number | null,
): Omit<RendererDiagnostics, "terminalWebgl"> {
  return {
    userAgent,
    webkitVersion: /AppleWebKit\/([\d.]+)/.exec(userAgent)?.[1] ?? null,
    webkitReleaseVersion: /(?:^|\s)Version\/([\d.]+)/.exec(userAgent)?.[1] ?? null,
    linuxWebKitGtk: isLinuxWebKitGtk(userAgent),
    devicePixelRatio,
  };
}

export function rendererDiagnostics(): RendererDiagnostics {
  const probe = getCachedWebglProbe();
  return {
    ...parseRendererInfo(
      typeof navigator === "undefined" ? "" : navigator.userAgent,
      typeof window === "undefined" ? null : window.devicePixelRatio,
    ),
    terminalWebgl: probe
      ? { use: probe.use, reason: probe.reason, glRenderer: probe.renderer }
      : null,
  };
}

export interface PerfDiagnostics {
  version: 3;
  enabled: boolean;
  observedEntryTypes: string[];
  renderer: RendererDiagnostics;
  startup: StartupMark[];
  traceCount: number;
  summaries: KindSummary[];
  traces: CompletedTrace[];
}

export function exportDiagnostics(): PerfDiagnostics {
  return {
    version: 3,
    enabled: traceEnabled,
    observedEntryTypes: observableEntryTypes(),
    renderer: rendererDiagnostics(),
    startup: getStartupMarks(),
    traceCount: completedTraceCount,
    summaries: summarizeTraces(),
    traces: getTraces(),
  };
}

if (traceEnabled && typeof window !== "undefined") {
  (window as unknown as { codemuxPerf?: unknown }).codemuxPerf = {
    getTraces,
    clearTraces,
    summarize: summarizeTraces,
    renderer: rendererDiagnostics,
    export: exportDiagnostics,
  };
}
