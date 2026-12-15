/**
 * Throttled, ordered write pump for a single xterm Terminal.
 *
 * Every byte destined for the terminal — disk scrollback restore, the PTY
 * reattach replay, and steady live output — is funneled through one pump
 * instance. On a workspace/tab switch the freshly mounted pane reattaches the
 * PTY output channel, and the backend's `attach_pty_output` replays its
 * `pending_output` ring as up to OUTPUT_BUFFER_BYTE_LIMIT / PTY_BATCH_SIZE
 * (≈ 256 MiB / 32 KiB ≈ 8000) back-to-back 32 KiB chunks. Writing that whole
 * backlog to xterm in one synchronous run pegs the renderer's main thread
 * (Tauri IPC dispatch + xterm escape-sequence parsing) for hundreds of ms to
 * seconds — the "freeze on click, then text pours in" symptom. Restoring a
 * multi-thousand-line disk scrollback in a single `term.write` does the same.
 *
 * The pump drains up to `budgetBytes` per macrotask and then yields, so paint
 * and input interleave between batches: the pane is interactive immediately
 * and history fills in over a few frames instead of blocking the switch.
 *
 * Ordering: a single FIFO queue with one producer path per source and one
 * drain loop guarantees bytes hit xterm in enqueue order. That matters because
 * xterm's parser is stateful — historical bytes must be written before live
 * bytes or the alt-screen / cursor state across the boundary scrambles. Callers
 * enqueue scrollback first, then attach the live channel.
 *
 * Single-flight: `drain` guards on `pumpRunning`, so a kick during an active
 * drain is a no-op and the running loop picks up newly queued items on its next
 * iteration. `cancel()` stops the loop (checked between every write) and drops
 * the queue, so an unmount mid-drain can't write into a disposed terminal.
 *
 * This is the consumer-side throttle first written for the (now-dead)
 * persistent-cache path in commit 59081d8, extracted here so the live
 * `TerminalPane` path uses it and it is unit-testable in isolation.
 */

export const DEFAULT_PUMP_BUDGET_BYTES = 256 * 1024;

/** Default slice size for `enqueueString`. A large scrollback string is cut
 *  into pieces of this many UTF-16 code units (never splitting a surrogate
 *  pair) so it shares the same throttled drain as live output. */
export const DEFAULT_PUMP_SLICE_CHARS = 256 * 1024;

/**
 * Default PTY producer flow-control watermarks (queued bytes).
 *
 * `enqueue`d PTY bytes that haven't yet been handed to xterm accumulate in the
 * pump's FIFO. Under a sustained flood — `yes`, `cat huge-file`, a verbose
 * build, a runaway agent — a fast producer outruns the throttled drain and the
 * queue would grow without bound, ballooning renderer memory. When the queued
 * byte total crosses HIGH the pump fires `onHighWatermark` (the live path asks
 * the backend to pause the PTY read loop, so the child blocks on `write()` once
 * the kernel PTY buffer fills — real backpressure to the producer). It fires
 * `onLowWatermark` once the queue drains back below LOW. The watermarks are
 * deliberately generous so ordinary bursts and the multi-MB reattach replay
 * (already spread out by the pump) don't trip backpressure — only genuine
 * floods do. Matches the constants from the prior (disabled) cache design.
 */
export const DEFAULT_FLOW_HIGH_WATERMARK_BYTES = 16 * 1024 * 1024;
export const DEFAULT_FLOW_LOW_WATERMARK_BYTES = 4 * 1024 * 1024;

export interface WritePumpOptions {
  budgetBytes?: number;
  sliceChars?: number;
  yieldToMacrotask?: () => Promise<void>;
  highWatermarkBytes?: number;
  lowWatermarkBytes?: number;
  /** Fired exactly once each time the queue crosses from below HIGH to above
   *  it (hysteresis: re-arms only after a subsequent drop below LOW). The live
   *  path pauses the PTY read loop here. Errors thrown are not caught — keep
   *  the callback non-throwing. */
  onHighWatermark?: () => void;
  /** Fired exactly once each time the queue drains below LOW after having been
   *  above HIGH. The live path resumes the PTY read loop here. */
  onLowWatermark?: () => void;
}

export interface TerminalWritePump {
  enqueue(data: Uint8Array): void;
  enqueueString(data: string): void;
  cancel(): void;
  flush(): Promise<void>;
  readonly cancelled: boolean;
  readonly pending: number;
  readonly queuedBytes: number;
  readonly flowPaused: boolean;
}

export function createWritePump(
  write: (data: Uint8Array | string) => void,
  options: WritePumpOptions = {},
): TerminalWritePump {
  const budgetBytes = options.budgetBytes ?? DEFAULT_PUMP_BUDGET_BYTES;
  const sliceChars = options.sliceChars ?? DEFAULT_PUMP_SLICE_CHARS;
  const yieldToMacrotask =
    options.yieldToMacrotask ??
    (() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const highWatermarkBytes =
    options.highWatermarkBytes ?? DEFAULT_FLOW_HIGH_WATERMARK_BYTES;
  const lowWatermarkBytes =
    options.lowWatermarkBytes ?? DEFAULT_FLOW_LOW_WATERMARK_BYTES;
  const onHighWatermark = options.onHighWatermark;
  const onLowWatermark = options.onLowWatermark;

  const queue: Array<Uint8Array | string | (() => void)> = [];
  let pumpRunning = false;
  let cancelled = false;
  // Running total of `queue` item byte lengths, kept in lockstep with the
  // queue (enqueue adds, drain subtracts) so the watermark check is O(1)
  // instead of summing the queue. String slices count their UTF-16 length —
  // consistent with how the budget accounting treats them.
  let queuedBytes = 0;
  // Hysteresis latch: true between a HIGH crossing and the subsequent drop
  // below LOW. Gates both callbacks so each fires exactly once per cycle and
  // ordinary bursts that hover near a watermark don't thrash pause/resume.
  let overHigh = false;

  const checkHighWatermark = (): void => {
    if (overHigh) return;
    if (queuedBytes <= highWatermarkBytes) return;
    overHigh = true;
    onHighWatermark?.();
  };

  const checkLowWatermark = (): void => {
    if (!overHigh) return;
    if (queuedBytes >= lowWatermarkBytes) return;
    overHigh = false;
    onLowWatermark?.();
  };

  const drain = async (): Promise<void> => {
    if (pumpRunning) return;
    pumpRunning = true;
    try {
      while (queue.length > 0 && !cancelled) {
        let budget = budgetBytes;
        while (queue.length > 0 && budget > 0 && !cancelled) {
          const next = queue.shift()!;
          if (typeof next === "function") {
            next();
            continue;
          }
          budget -= next.length;
          queuedBytes -= next.length;
          if (queuedBytes < 0) queuedBytes = 0;
          write(next);
          checkLowWatermark();
        }
        await yieldToMacrotask();
      }
    } finally {
      pumpRunning = false;
    }
  };

  return {
    enqueue(data: Uint8Array): void {
      if (cancelled) return;
      queue.push(data);
      queuedBytes += data.length;
      checkHighWatermark();
      void drain();
    },
    enqueueString(data: string): void {
      if (cancelled || data.length === 0) return;
      let i = 0;
      while (i < data.length) {
        let end = Math.min(i + sliceChars, data.length);
        if (end < data.length) {
          const code = data.charCodeAt(end - 1);
          if (code >= 0xd800 && code <= 0xdbff) end += 1;
        }
        const slice = data.slice(i, end);
        queue.push(slice);
        queuedBytes += slice.length;
        i = end;
      }
      checkHighWatermark();
      void drain();
    },
    flush(): Promise<void> {
      if (cancelled) return Promise.resolve();
      return new Promise(resolve => {
        queue.push(resolve);
        void drain();
      });
    },
    cancel(): void {
      cancelled = true;
      for (const item of queue) if (typeof item === "function") item();
      queue.length = 0;
      queuedBytes = 0;
    },
    get cancelled(): boolean {
      return cancelled;
    },
    get pending(): number {
      return queue.length;
    },
    get queuedBytes(): number {
      return queuedBytes;
    },
    get flowPaused(): boolean {
      return overHigh;
    },
  };
}
