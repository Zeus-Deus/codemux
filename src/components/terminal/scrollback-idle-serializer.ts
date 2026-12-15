/**
 * Opportunistic idle-time scrollback serializer for a single xterm pane.
 *
 * ── Why this exists ──
 * Switching away from a workspace unmounts every terminal pane. TerminalPane's
 * unmount cleanup serializes the xterm buffer (`serializeAddon.serialize()`) so
 * the scrollback survives the React lifecycle and can be restored on return.
 * That serialize is synchronous main-thread work and, for plain shells with a
 * deep scrollback, is the dominant cost of the switch — the known >30ms hotspot
 * (issue #128). Alt-screen panes already skip it; the exposure is ordinary
 * shells that have accumulated scrollback.
 *
 * ── The idea ──
 * Instead of paying the whole serialize on the latency-critical unmount path,
 * do it opportunistically while the pane is idle and the user isn't switching.
 * We watch the byte stream: after output has been quiet for `settleMs` we take
 * one serialize during a `requestIdleCallback` slot and cache the result. When
 * the pane later unmounts, if that cache is still up to date we hand it straight
 * to the payload builder and skip the serialize entirely — the switch pays
 * nothing. If the cache is stale (output arrived since, or we're mid-serialize
 * cadence) the caller falls back to today's synchronous serialize, so
 * persistence semantics never regress.
 *
 * ── The keystroke-echo constraint ──
 * `notifyOutput()` runs for EVERY chunk written to xterm, including the
 * per-keystroke local echo. This repo has reverted three separate perf changes
 * for typing-latency regressions, so that path must stay O(1): a few field
 * assignments and a single branch. In particular we do NOT clearTimeout /
 * setTimeout on every chunk — we arm the settle-check timer only when one isn't
 * already pending and let it re-arm itself for the remaining quiet window. The
 * timer reads `lastOutputAt` to decide whether output has actually settled.
 *
 * ── Concurrency ──
 * JS is single-threaded and `serialize()` is synchronous, so no PTY output can
 * interleave with a serialize in progress — no locking is needed. We only have
 * to re-check staleness at the START of the idle callback, because output may
 * have arrived between scheduling the callback and it running.
 */

export type IdleHandle = number | ReturnType<typeof setTimeout>;

export interface IdleScrollbackSerializerOptions {
  serialize: () => string;
  /** True while xterm is showing the alternate screen (vim, htop, Claude Code,
   *  …). Alt-screen serializations are garbage and are never cached/restored. */
  isAlternateBuffer: () => boolean;
  settleMs?: number;
  minIntervalMs?: number;
  isEnabled?: () => boolean;
  now?: () => number;
  /**
   * Schedule an idle callback. The callback receives `didTimeout` — true when
   * the slot was granted only because the scheduler's timeout elapsed (the
   * main thread never actually went idle); `onIdle` uses it for the capped
   * contention defer. Defaults to `requestIdleCallback` (with a ~1000ms
   * timeout so a busy main thread can't starve it forever) when available —
   * WebKitGTK only gained rIC recently — falling back to `setTimeout(fn, 200)`,
   * which always reports `didTimeout: false`.
   * Injectable so tests drive it deterministically with fake timers.
   */
  requestIdle?: (cb: (didTimeout: boolean) => void) => IdleHandle;
  cancelIdle?: (handle: IdleHandle) => void;
}

export interface IdleScrollbackSerializer {
  notifyOutput(): void;
  notifyResize(): void;
  getFreshData(): { data: string } | null;
  dispose(): void;
}

const DEFAULT_SETTLE_MS = 1000;
const DEFAULT_MIN_INTERVAL_MS = 5000;

// Feature-detect rIC once at module load. jsdom (our test env) and older
// WebKitGTK lack it, so we transparently fall back to a short setTimeout. The
// pair must match: if we scheduled via setTimeout we must clear via clearTimeout.
const hasRequestIdleCallback =
  typeof requestIdleCallback === "function" &&
  typeof cancelIdleCallback === "function";

function defaultRequestIdle(cb: (didTimeout: boolean) => void): IdleHandle {
  if (hasRequestIdleCallback) {
    return requestIdleCallback((deadline) => cb(deadline.didTimeout), {
      timeout: 1000,
    });
  }
  return setTimeout(() => cb(false), 200);
}

function defaultCancelIdle(handle: IdleHandle): void {
  if (hasRequestIdleCallback) {
    cancelIdleCallback(handle as number);
  } else {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
}

export function createIdleScrollbackSerializer(
  options: IdleScrollbackSerializerOptions,
): IdleScrollbackSerializer {
  const { serialize, isAlternateBuffer } = options;
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const isEnabled = options.isEnabled ?? (() => true);
  const now = options.now ?? (() => performance.now());
  const requestIdle = options.requestIdle ?? defaultRequestIdle;
  const cancelIdle = options.cancelIdle ?? defaultCancelIdle;

  let cachedData: string | null = null;
  let lastOutputAt = 0;
  let lastSerializeAt = -Infinity;
  let consecutiveTimeoutDefers = 0;

  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let idleHandle: IdleHandle | null = null;
  let disposed = false;

  const armSettle = (delay: number): void => {
    if (settleTimer !== null || disposed) return;
    settleTimer = setTimeout(onSettleTimer, delay);
  };

  function onSettleTimer(): void {
    settleTimer = null;
    if (disposed || cachedData !== null) return;

    const t = now();
    const sinceOutput = t - lastOutputAt;
    if (sinceOutput < settleMs) {
      armSettle(settleMs - sinceOutput);
      return;
    }
    const sinceSerialize = t - lastSerializeAt;
    if (sinceSerialize < minIntervalMs) {
      armSettle(minIntervalMs - sinceSerialize);
      return;
    }

    if (idleHandle === null) {
      idleHandle = requestIdle(onIdle);
    }
  }

  function onIdle(didTimeout: boolean): void {
    idleHandle = null;
    if (disposed || cachedData !== null) return;

    if (!isEnabled()) {
      return;
    }

    if (didTimeout && consecutiveTimeoutDefers < 2) {
      consecutiveTimeoutDefers++;
      armSettle(settleMs);
      return;
    }
    consecutiveTimeoutDefers = 0;

    const sinceOutput = now() - lastOutputAt;
    if (sinceOutput < settleMs) {
      armSettle(settleMs - sinceOutput);
      return;
    }
    if (isAlternateBuffer()) {
      return;
    }

    try {
      cachedData = serialize();
      lastSerializeAt = now();
    } catch (err) {
      console.error(
        "[codemux::scrollback-idle] idle serialize failed, staying dirty:",
        err,
      );
    }
  }

  const markDirtyAndArm = (): void => {
    if (disposed) return;
    cachedData = null;
    lastOutputAt = now();
    armSettle(settleMs);
  };

  return {
    notifyOutput(): void {
      markDirtyAndArm();
    },
    notifyResize(): void {
      markDirtyAndArm();
    },
    getFreshData(): { data: string } | null {
      if (cachedData === null || isAlternateBuffer()) return null;
      return { data: cachedData };
    },
    dispose(): void {
      disposed = true;
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (idleHandle !== null) {
        cancelIdle(idleHandle);
        idleHandle = null;
      }
    },
  };
}
