/**
 * Post-paint teardown queue for terminal panes.
 *
 * ── Why this exists ──
 * A workspace switch unmounts every terminal pane, and React runs the outgoing
 * pane's cleanup before the incoming pane can paint. Most of that cleanup is
 * cheap and has to stay synchronous (it stops input/output flow). The tail is
 * not: serializing the xterm buffer for scrollback persistence is a >30ms
 * main-thread block on a deep scrollback, and `term.dispose()` plus the WebGL
 * addon teardown are not free either. None of it is observable to the incoming
 * pane, so none of it needs to happen before the switch paints.
 *
 * This module parks that tail and runs it after the next paint, at idle:
 * double `requestAnimationFrame` (the second frame callback runs after the
 * commit that includes the incoming pane has been painted) then
 * `requestIdleCallback` with a timeout so a busy main thread can't starve it.
 *
 * ── The bounds, and why they are not negotiable ──
 * This repo has rolled back two separate attempts at keeping terminals alive
 * across switches (`14735bf` → `2baa42f`), for two specific failure modes:
 *
 *   1. Parked xterm instances that stayed subscribed to PTY output made every
 *      keystroke pay N× the render cost. A job parked here is already detached
 *      from the backend and its write pump is cancelled by the synchronous part
 *      of the cleanup, so a parked terminal consumes nothing — it only holds
 *      memory, and only until the next idle slot.
 *   2. Undisposed WebGL addons leaked GPU contexts until the browser's ~16
 *      context cap was exhausted and terminals rendered blank. The parked job
 *      still disposes the addon; the queue holds at most
 *      `MAX_PARKED_TEARDOWNS` jobs (a third park runs the oldest synchronously
 *      first), and TerminalPane flushes a session's parked job before creating
 *      a replacement Terminal for that same session. Extra live contexts are
 *      therefore capped at `MAX_PARKED_TEARDOWNS` and are transient.
 *
 * Everything here is a module-level singleton because the queue's whole job is
 * to bound work across panes that never see each other.
 */

export type TeardownHandle = number | ReturnType<typeof setTimeout>;

export interface DeferredTeardown {
  sessionId: string;
  /** The parked work. Runs exactly once, and never throws to the caller. */
  run: () => void;
}

export interface TeardownScheduler {
  requestFrame: (cb: () => void) => TeardownHandle;
  cancelFrame: (handle: TeardownHandle) => void;
  requestIdle: (cb: () => void) => TeardownHandle;
  cancelIdle: (handle: TeardownHandle) => void;
}

export const MAX_PARKED_TEARDOWNS = 2;

const IDLE_TIMEOUT_MS = 500;
/** Fallback delay where `requestIdleCallback` is unavailable (older WebKitGTK,
 *  jsdom). Long enough to clear the switch, short enough to bound the park. */
const IDLE_FALLBACK_MS = 200;

// Feature-detect once at module load, same policy as the idle serializer: the
// request/cancel pair must match, so detect them together.
const hasRequestAnimationFrame =
  typeof requestAnimationFrame === "function" &&
  typeof cancelAnimationFrame === "function";
const hasRequestIdleCallback =
  typeof requestIdleCallback === "function" &&
  typeof cancelIdleCallback === "function";

const defaultScheduler: TeardownScheduler = {
  requestFrame: (cb) =>
    hasRequestAnimationFrame ? requestAnimationFrame(() => cb()) : setTimeout(cb, 0),
  cancelFrame: (handle) => {
    if (hasRequestAnimationFrame) cancelAnimationFrame(handle as number);
    else clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
  requestIdle: (cb) =>
    hasRequestIdleCallback
      ? requestIdleCallback(() => cb(), { timeout: IDLE_TIMEOUT_MS })
      : setTimeout(cb, IDLE_FALLBACK_MS),
  cancelIdle: (handle) => {
    if (hasRequestIdleCallback) cancelIdleCallback(handle as number);
    else clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

let scheduler: TeardownScheduler = defaultScheduler;

export function setTeardownScheduler(next: TeardownScheduler | null): void {
  scheduler = next ?? defaultScheduler;
}

interface ParkedJob {
  sessionId: string;
  run: () => void;
  ran: boolean;
  cancel: () => void;
}

const queue: ParkedJob[] = [];

function runJob(job: ParkedJob): void {
  // Exactly-once: the rAF/idle chain and an explicit flush can race, and a job
  // holds a Terminal that must not be disposed twice.
  if (job.ran) return;
  job.ran = true;
  const index = queue.indexOf(job);
  if (index !== -1) queue.splice(index, 1);
  job.cancel();
  try {
    job.run();
  } catch (err) {
    console.error("[codemux::terminal-teardown] parked teardown failed:", err);
  }
}

function schedule(job: ParkedJob): void {
  const owned = scheduler;
  let handle: TeardownHandle | null = null;
  let waitingOnFrame = true;

  job.cancel = () => {
    if (handle === null) return;
    if (waitingOnFrame) owned.cancelFrame(handle);
    else owned.cancelIdle(handle);
    handle = null;
  };

  handle = owned.requestFrame(() => {
    handle = owned.requestFrame(() => {
      waitingOnFrame = false;
      handle = owned.requestIdle(() => {
        handle = null;
        runJob(job);
      });
    });
  });
}

export function parkTeardown(job: DeferredTeardown): void {
  flushTeardown(job.sessionId);
  while (queue.length > 0 && queue.length >= MAX_PARKED_TEARDOWNS) {
    runJob(queue[0]);
  }
  const parked: ParkedJob = {
    sessionId: job.sessionId,
    run: job.run,
    ran: false,
    cancel: () => {},
  };
  queue.push(parked);
  schedule(parked);
}

export function flushTeardown(sessionId: string): void {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].sessionId === sessionId) runJob(queue[i]);
  }
}

export function flushAllTeardowns(): void {
  while (queue.length > 0) runJob(queue[0]);
}

export function pendingTeardownSessionIds(): string[] {
  return queue.map((job) => job.sessionId);
}
