/**
 * ┌──────────────────────────────────────────────────────────────────────┐
 * │ DISABLED — NOT WIRED INTO THE LIVE APP.                                │
 * │                                                                        │
 * │ The live terminal render path is the per-mount lifecycle in            │
 * │ TerminalPane.tsx (it constructs its own xterm on mount and disposes    │
 * │ it on unmount). This module-level persistent cache was shipped in      │
 * │ commit 14735bf ("persist xterm instances across workspace switches")   │
 * │ and ROLLED BACK in 2baa42f ("restore pane-local terminal lifecycle")   │
 * │ for input-lag / malformed-render regressions. Nothing in production    │
 * │ calls getOrCreateTerminal / attachToContainer / detachFromContainer —  │
 * │ only terminal-cache.test.ts does, so the cache Map is never populated  │
 * │ and useTerminalCacheGc / applyThemeToAllTerminals operate on an empty  │
 * │ map. The flow-control / backpressure code below is therefore inert.    │
 * │                                                                        │
 * │ Retained (not deleted) as the basis for a possible future revival      │
 * │ behind a feature flag (the "keep instances alive, reparent the DOM"    │
 * │ approach is the true-instant fix; it must be live-verified first).     │
 * │ The consumer-side write throttle this file pioneered now lives on the  │
 * │ live path in ./terminal-write-pump.ts. Do NOT assume this file runs.   │
 * └──────────────────────────────────────────────────────────────────────┘
 *
 * Terminal cache: keeps xterm.js Terminal instances alive across React unmounts.
 *
 * The xterm Terminal, its addons, the persistent wrapper <div>, the PTY-output
 * channel attachment, and the input handlers all live in this module-level
 * cache keyed by sessionId. React's TerminalPane becomes a thin DOM-attach
 * wrapper that reparents the cached <div> in and out of its layout container.
 *
 * Lifetime invariant: the cache entry exists for the lifetime of the PTY
 * session. It is created on first mount (cold start) and disposed only when
 * the session ends (close button, workspace delete, app shutdown).
 *
 * Park / activate semantics: workspace switches reparent the wrapper into a
 * hidden parking node but NEVER call term.dispose(). Unlike the first
 * v0.1.30 persistence implementation, parking DOES detach the PTY output
 * channel so hidden workspaces do not keep pushing bytes through Tauri IPC
 * and xterm parsing on the renderer main thread. On activate we reattach the
 * channel and Rust replays pending_output into the SAME xterm instance, so
 * mode flags / cursor / alt-screen state still advance from the correct prior
 * state instead of replaying into a fresh terminal.
 *
 * Phantom query replies (the `?62;...` glitch class that 0.1.30 was working
 * around) are prevented at the xterm parser layer via suppressQueryResponses()
 * — see ./query-suppression.ts.
 *
 * Design references:
 * - v0.1.29 TerminalPane: detach PTY output on unmount for low input latency
 * - the standard persistent-wrapper-div reparenting pattern used by terminal
 *   UIs that keep instances alive across view switches
 */
import { Terminal } from "@xterm/xterm";
import type { ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import {
  attachPtyOutput,
  detachPtyOutput,
  pausePtyOutput,
  resumePtyOutput,
  getTerminalScrollback,
  cacheTerminalScrollback,
  uncacheTerminalScrollback,
  Channel,
  type ScrollbackPayload,
} from "@/tauri/commands";
import { writePtyInput } from "./pty-input";
import {
  scanKittySequences,
  applyKittyStack,
  kittyFlags,
} from "@/lib/kitty-keyboard";
import { useAppStore, getSessionWorkspaceId } from "@/stores/app-store";
import { useSyncedSettingsStore } from "@/stores/synced-settings-store";
import { registerTerminalForSerialize } from "@/hooks/use-scrollback-serializer";
import { suppressQueryResponses } from "./query-suppression";

const PARKING_NODE_ID = "codemux-terminal-parking";

/**
 * Terminal output flow control watermarks.
 *
 * `writeQueue` holds PTY bytes received over IPC but not yet handed to xterm
 * (the throttled `pumpWrites` drains ~one chunk per macrotask to keep the
 * main thread responsive). Under a sustained flood — `yes`, `cat huge-file`,
 * a verbose build, a runaway agent — a fast producer outruns that drain and
 * the queue would grow without bound, ballooning renderer memory.
 *
 * When the queued byte count crosses HIGH we ask the backend to pause the
 * PTY read loop; the child then blocks on `write()` once the kernel PTY
 * buffer fills (real backpressure to the producer). We resume once the queue
 * drains below LOW. The watermarks are deliberately generous so ordinary
 * bursts and the multi-MB reattach-replay (already spread out by the pump)
 * never trip backpressure — only genuine floods do.
 *
 * Backpressure is enforced only on the daemon spawn path; in-process sessions
 * treat pause/resume as a no-op and keep their prior behavior. The backend
 * carries its own fail-safes (resume on attach/close + a max-park backstop)
 * so a dropped resume can never wedge a PTY.
 */
const FLOW_HIGH_WATERMARK_BYTES = 16 * 1024 * 1024;
const FLOW_LOW_WATERMARK_BYTES = 4 * 1024 * 1024;

const SHARED_DECODER = new TextDecoder("utf-8", { fatal: false });

function maybeKittyOrDA(data: Uint8Array): boolean {
  const last = data.length - 2;
  for (let i = 0; i < last; i++) {
    if (data[i] === 0x1b && data[i + 1] === 0x5b) {
      const c = data[i + 2];
      if (c === 0x3e || c === 0x3c || c === 0x3f || c === 0x63) return true;
    }
  }
  return false;
}

export interface TerminalCreateOptions {
  paneId: string | null;
  fontFamily: string;
  fontSize: number;
  cursorStyle: "bar" | "block" | "underline";
  theme: ITheme;
}

export interface CachedTerminal {
  sessionId: string;
  terminal: Terminal;
  wrapperEl: HTMLDivElement;
  fitAddon: FitAddon;
  serializeAddon: SerializeAddon;
  unicode11Addon: Unicode11Addon;
  lastDims: { cols: number; rows: number };
  paneId: string | null;
  disposed: boolean;
  parked: boolean;
  outputAttached: boolean;
  outputAttachPromise: Promise<void> | null;
  outputAttachEpoch: number;
  kittyStack: number[];
  kittyLevel: number;
  /** Pending PTY-output chunks queued from the channel callback. Drained
   *  by `pumpWrites` which yields to the macrotask queue between writes
   *  so a multi-MB pending_output replay on workspace reattach can't
   *  monopolise the main thread. Without throttling, Rust replays the
   *  entire backlog (capped at 256 MiB by `OUTPUT_BUFFER_BYTE_LIMIT`)
   *  through thousands of back-to-back channel sends; the renderer then
   *  parses thousands of IPC payloads + xterm escape sequences in one
   *  go and freezes hard with input dead until parsing finishes. */
  writeQueue: Uint8Array[];
  writeQueueBytes: number;
  flowPaused: boolean;
  writePumpRunning: boolean;
  cleanups: Array<() => void>;
}

const cache = new Map<string, CachedTerminal>();

function ensureParkingNode(): HTMLElement {
  let node = document.getElementById(PARKING_NODE_ID);
  if (!node) {
    node = document.createElement("div");
    node.id = PARKING_NODE_ID;
    node.style.position = "absolute";
    node.style.width = "0";
    node.style.height = "0";
    node.style.overflow = "hidden";
    node.style.visibility = "hidden";
    node.style.pointerEvents = "none";
    document.body.appendChild(node);
  }
  return node;
}

function extractBytes(payload: unknown): Uint8Array | null {
  if (payload instanceof Uint8Array) return payload;
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (Array.isArray(payload)) return new Uint8Array(payload as number[]);
  if (typeof payload === "string") return new TextEncoder().encode(payload);
  // Cross-realm typed-array fallback. The `instanceof Uint8Array` check above
  // returns false when payload was constructed in a different module realm
  // (Vitest's mock isolation hits this; a future Tauri Channel that crossed
  // a worker boundary could too). ArrayBuffer.isView is realm-agnostic.
  if (
    payload &&
    typeof payload === "object" &&
    ArrayBuffer.isView(payload as ArrayBufferView)
  ) {
    const view = payload as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  return null;
}

function scanKittyProtocol(entry: CachedTerminal, data: Uint8Array) {
  if (!maybeKittyOrDA(data)) return;
  const decoded = SHARED_DECODER.decode(data);
  const scan = scanKittySequences(decoded);

  if (scan.hasQuery) {
    writePtyInput(entry.sessionId, `\x1b[?${kittyFlags(entry.kittyStack)}u`);
  }
  entry.kittyStack = applyKittyStack(
    entry.kittyStack,
    scan.pushValues,
    scan.popCount,
    scan.hasDAQuery,
  );
  entry.kittyLevel = kittyFlags(entry.kittyStack);
}

function buildScrollbackPayload(
  entry: CachedTerminal,
): ScrollbackPayload | null {
  const t = entry.terminal;
  const sa = entry.serializeAddon;
  const sid = entry.sessionId;

  const appState = useAppStore.getState().appState;
  if (!appState) return null;

  const session = appState.terminal_sessions.find(
    (s) => s.session_id === sid,
  );
  if (!session) return null;

  const workspaceId = getSessionWorkspaceId(sid);

  const scrollbackLines =
    useSyncedSettingsStore.getState().settings.session_restore.scrollback_lines;
  const data = sa.serialize({ scrollback: scrollbackLines });

  return {
    pane_id: entry.paneId ?? sid,
    session_id: sid,
    workspace_id: workspaceId ?? "",
    working_directory: session.cwd,
    original_command: session.original_command,
    cols: session.cols,
    rows: session.rows,
    data,
    adapter_captures: session.adapter_captures ?? {},
    adapter_id: null,
    alternate_buffer: t.buffer.active.type === "alternate",
  };
}

/**
 * Construct a new xterm Terminal, load addons, and wire up the input handler
 * + PTY-output channel. Returns a CachedTerminal whose wrapperEl lives in the
 * parking node until attachToContainer reparents it.
 */
function createCachedTerminal(
  sessionId: string,
  options: TerminalCreateOptions,
): CachedTerminal {
  const wrapperEl = document.createElement("div");
  wrapperEl.className = "codemux-terminal-wrapper";
  wrapperEl.style.width = "100%";
  wrapperEl.style.height = "100%";
  ensureParkingNode().appendChild(wrapperEl);

  const terminal = new Terminal({
    fontFamily: options.fontFamily,
    theme: options.theme,
    convertEol: false,
    cursorBlink: true,
    cursorWidth: 2,
    lineHeight: 1.15,
    letterSpacing: 0,
    fontSize: options.fontSize,
    cursorStyle: options.cursorStyle,
    altClickMovesCursor: true,
    // Required so Unicode11Addon.activate() can call terminal.unicode.register
    // — `unicode.activeVersion = "11"` is a proposed API in xterm 6.x.
    allowProposedApi: true,
  });

  const fitAddon = new FitAddon();
  const serializeAddon = new SerializeAddon();
  const unicode11Addon = new Unicode11Addon();

  terminal.loadAddon(unicode11Addon);
  terminal.unicode.activeVersion = "11";
  terminal.loadAddon(fitAddon);
  terminal.loadAddon(serializeAddon);

  // xterm needs to be open()'d into a real DOM element so its renderer can
  // measure cells. Even while parked the wrapper is in the body, so this
  // works. WebGL is loaded lazily after open() returns.
  terminal.open(wrapperEl);

  const entry: CachedTerminal = {
    sessionId,
    terminal,
    wrapperEl,
    fitAddon,
    serializeAddon,
    unicode11Addon,
    lastDims: { cols: 0, rows: 0 },
    paneId: options.paneId,
    disposed: false,
    parked: true,
    outputAttached: false,
    outputAttachPromise: null,
    outputAttachEpoch: 0,
    kittyStack: [],
    kittyLevel: 0,
    writeQueue: [],
    writeQueueBytes: 0,
    flowPaused: false,
    writePumpRunning: false,
    cleanups: [],
  };

  const cleanupQuerySuppression = suppressQueryResponses(terminal);
  entry.cleanups.push(cleanupQuerySuppression);

  const dataDisposable = terminal.onData((data) => {
    if (entry.disposed) return;
    writePtyInput(sessionId, data);
  });
  entry.cleanups.push(() => dataDisposable.dispose());

  const unregisterSerialize = registerTerminalForSerialize(sessionId, () =>
    buildScrollbackPayload(entry),
  );
  entry.cleanups.push(unregisterSerialize);

  return entry;
}

/**
 * Drain `entry.writeQueue` into `entry.terminal.write`, yielding to the
 * macrotask queue between chunks so the main thread can interleave input
 * handling, paint, and xterm's internal parser tick.
 *
 * Why this exists: on workspace reattach, Rust replays the session's
 * `pending_output` ring (capped at `OUTPUT_BUFFER_BYTE_LIMIT` = 256 MiB) by
 * firing a channel send for each ~32 KiB chunk in the deque. Without
 * throttling, the channel callback ran `terminal.write` synchronously for
 * thousands of chunks in succession; the renderer pegged on Tauri IPC
 * dispatch + xterm parser work for several seconds, input died, and the
 * webview hit ~1 GB RSS before recovering. setTimeout(0) is the cheapest
 * yield that crosses a macrotask boundary, which is what the browser uses
 * to schedule input/paint between long-running JS tasks.
 *
 * Re-entry: the pump is single-flight per entry (`writePumpRunning`).
 * Any callback that queues bytes during an active drain just appends to
 * `writeQueue`; the running pump picks them up on its next iteration.
 */
async function pumpWrites(entry: CachedTerminal): Promise<void> {
  if (entry.writePumpRunning) return;
  entry.writePumpRunning = true;
  try {
    while (entry.writeQueue.length > 0 && !entry.disposed) {
      const next = entry.writeQueue.shift();
      if (!next) continue;
      entry.writeQueueBytes -= next.length;
      if (entry.writeQueueBytes < 0) entry.writeQueueBytes = 0;
      entry.terminal.write(next);
      maybeReleaseBackpressure(entry);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  } finally {
    entry.writePumpRunning = false;
  }
}

function maybeApplyBackpressure(entry: CachedTerminal): void {
  if (entry.flowPaused) return;
  if (entry.writeQueueBytes <= FLOW_HIGH_WATERMARK_BYTES) return;
  entry.flowPaused = true;
  pausePtyOutput(entry.sessionId).catch((err) => {
    entry.flowPaused = false;
    console.error(
      `[Codemux] flow-control pause failed for ${entry.sessionId}:`,
      err,
    );
  });
}

/**
 * Release backpressure once the queue has drained below the LOW watermark.
 * Called from the pump after each chunk. On failure we still clear
 * `flowPaused` (fail open): the backend's attach/close/max-park fail-safes
 * guarantee the PTY resumes regardless, and a fresh flood will re-pause.
 */
function maybeReleaseBackpressure(entry: CachedTerminal): void {
  if (!entry.flowPaused) return;
  if (entry.writeQueueBytes >= FLOW_LOW_WATERMARK_BYTES) return;
  entry.flowPaused = false;
  resumePtyOutput(entry.sessionId).catch((err) => {
    console.error(
      `[Codemux] flow-control resume failed for ${entry.sessionId}:`,
      err,
    );
  });
}

/**
 * Wire up the PTY → xterm channel while the terminal is visible. Hidden panes
 * detach the backend channel to preserve v0.1.29 input latency; reattach uses
 * Rust's pending_output replay and writes into the same xterm instance.
 */
async function attachPtyChannel(entry: CachedTerminal): Promise<void> {
  if (entry.disposed || entry.outputAttached) return;
  if (entry.outputAttachPromise) return entry.outputAttachPromise;

  const epoch = entry.outputAttachEpoch;
  const channel = new Channel<unknown>((payload) => {
    if (entry.disposed) return;
    const bytes = extractBytes(payload);
    if (!bytes) return;
    scanKittyProtocol(entry, bytes);
    entry.writeQueue.push(bytes);
    entry.writeQueueBytes += bytes.length;
    maybeApplyBackpressure(entry);
    void pumpWrites(entry);
  });

  const promise = attachPtyOutput(entry.sessionId, channel)
    .then(() => {
      if (entry.disposed || entry.outputAttachEpoch !== epoch) {
        detachPtyOutput(entry.sessionId).catch(console.error);
        return;
      }
      entry.outputAttached = true;
    })
    .finally(() => {
      if (entry.outputAttachPromise === promise) {
        entry.outputAttachPromise = null;
      }
    });

  entry.outputAttachPromise = promise;
  return promise;
}

function detachPtyChannel(entry: CachedTerminal): void {
  entry.outputAttachEpoch += 1;
  const shouldDetach = entry.outputAttached || entry.outputAttachPromise !== null;
  entry.outputAttached = false;
  if (entry.flowPaused) {
    entry.flowPaused = false;
    resumePtyOutput(entry.sessionId).catch(console.error);
  }
  if (shouldDetach) {
    detachPtyOutput(entry.sessionId).catch(console.error);
  }
}

async function restoreScrollback(entry: CachedTerminal): Promise<void> {
  const restoreEnabled =
    useSyncedSettingsStore.getState().settings.session_restore.enabled;
  if (!restoreEnabled) return;

  const workspaceId = getSessionWorkspaceId(entry.sessionId);
  if (!workspaceId || !entry.paneId) return;

  try {
    const scrollback = await getTerminalScrollback(
      workspaceId,
      entry.paneId,
    );
    if (!scrollback || entry.disposed) return;
    if (!scrollback.meta.alternate_buffer && scrollback.data) {
      entry.terminal.write(scrollback.data);
      entry.terminal.write(
        "\r\n\x1b[2m── session restored ──\x1b[0m\r\n\r\n",
      );
    }
  } catch {
    // Restore failed — fresh shell is still usable
  }
}

export async function getOrCreateTerminal(
  sessionId: string,
  options: TerminalCreateOptions,
): Promise<{ entry: CachedTerminal; isNew: boolean }> {
  const existing = cache.get(sessionId);
  if (existing) {
    existing.paneId = options.paneId;
    return { entry: existing, isNew: false };
  }

  const entry = createCachedTerminal(sessionId, options);
  cache.set(sessionId, entry);

  uncacheTerminalScrollback(sessionId).catch(() => {});

  try {
    await restoreScrollback(entry);
    if (entry.disposed) return { entry, isNew: true };
    await attachPtyChannel(entry);
  } catch (err) {
    if (cache.get(sessionId) === entry) {
      disposeTerminal(sessionId);
    }
    throw err;
  }
  return { entry, isNew: true };
}

export function attachToContainer(
  sessionId: string,
  containerEl: HTMLElement,
): CachedTerminal | null {
  const entry = cache.get(sessionId);
  if (!entry || entry.disposed) return null;

  if (entry.wrapperEl.parentElement !== containerEl) {
    containerEl.appendChild(entry.wrapperEl);
  }

  entry.parked = false;
  attachPtyChannel(entry).catch((err) => {
    console.error(`Failed to attach terminal output for ${sessionId}:`, err);
  });

  const { clientWidth, clientHeight } = containerEl;
  if (clientWidth > 0 && clientHeight > 0) {
    entry.fitAddon.fit();
  }
  return entry;
}

export function detachFromContainer(sessionId: string): void {
  const entry = cache.get(sessionId);
  if (!entry || entry.disposed) return;
  if (entry.parked) {
    detachPtyChannel(entry);
    return;
  }

  entry.parked = true;
  detachPtyChannel(entry);
  const parking = ensureParkingNode();
  if (entry.wrapperEl.parentElement !== parking) {
    parking.appendChild(entry.wrapperEl);
  }
}

export function disposeTerminal(sessionId: string): void {
  const entry = cache.get(sessionId);
  if (!entry) return;

  const restoreEnabled =
    useSyncedSettingsStore.getState().settings.session_restore.enabled;
  if (restoreEnabled) {
    const payload = buildScrollbackPayload(entry);
    if (payload && payload.data) {
      cacheTerminalScrollback(payload).catch(() => {});
    }
  }

  entry.disposed = true;
  cache.delete(sessionId);
  detachPtyChannel(entry);
  entry.writeQueue.length = 0;
  entry.writeQueueBytes = 0;

  for (const cleanup of entry.cleanups) {
    try {
      cleanup();
    } catch (err) {
      console.error("[Codemux] terminal cache cleanup failed", err);
    }
  }
  entry.cleanups = [];

  try {
    entry.terminal.dispose();
  } catch (err) {
    console.error("[Codemux] terminal.dispose failed", err);
  }

  if (entry.wrapperEl.parentElement) {
    entry.wrapperEl.parentElement.removeChild(entry.wrapperEl);
  }
}

export function applyThemeToAllTerminals(theme: ITheme): void {
  for (const entry of cache.values()) {
    if (entry.disposed) continue;
    try {
      entry.terminal.options.theme = theme;
    } catch (err) {
      console.error("[Codemux] failed to apply theme to cached terminal", err);
    }
  }
}

export function hasCachedTerminal(sessionId: string): boolean {
  return cache.has(sessionId);
}

export function peekCachedTerminal(sessionId: string): CachedTerminal | null {
  return cache.get(sessionId) ?? null;
}

export function _cacheSize(): number {
  return cache.size;
}
