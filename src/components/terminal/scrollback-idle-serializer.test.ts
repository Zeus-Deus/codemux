import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createIdleScrollbackSerializer,
  type IdleHandle,
} from "./scrollback-idle-serializer";

const SETTLE_MS = 1000;
const MIN_INTERVAL_MS = 5000;

function setup(overrides: { settleMs?: number; minIntervalMs?: number } = {}) {
  let clock = 0;
  let alt = false;
  let enabled = true;
  let pendingIdle: ((didTimeout: boolean) => void) | null = null;
  let idleHandles = 0;

  const cancelIdle = vi.fn((_handle: IdleHandle) => {
    pendingIdle = null;
  });
  const requestIdle = vi.fn((cb: (didTimeout: boolean) => void) => {
    pendingIdle = cb;
    return ++idleHandles;
  });
  const serialize = vi.fn(() => `DATA${serialize.mock.calls.length}`);

  const s = createIdleScrollbackSerializer({
    serialize,
    isAlternateBuffer: () => alt,
    isEnabled: () => enabled,
    settleMs: overrides.settleMs ?? SETTLE_MS,
    minIntervalMs: overrides.minIntervalMs ?? MIN_INTERVAL_MS,
    now: () => clock,
    requestIdle,
    cancelIdle,
  });

  return {
    s,
    serialize,
    requestIdle,
    cancelIdle,
    setAlt: (v: boolean) => {
      alt = v;
    },
    setEnabled: (v: boolean) => {
      enabled = v;
    },
    hasIdle: () => pendingIdle !== null,
    flushIdle: (didTimeout = false) => {
      const cb = pendingIdle;
      pendingIdle = null;
      if (cb) cb(didTimeout);
    },
    advance: async (ms: number) => {
      clock += ms;
      await vi.advanceTimersByTimeAsync(ms);
    },
  };
}

describe("scrollback-idle-serializer", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("does not serialize while output keeps arriving (chunks < settleMs apart)", async () => {
    const h = setup();

    h.s.notifyOutput();
    for (let i = 0; i < 6; i++) {
      await h.advance(SETTLE_MS / 2);
      h.s.notifyOutput();
    }
    expect(h.requestIdle).not.toHaveBeenCalled();
    expect(h.hasIdle()).toBe(false);
    expect(h.serialize).not.toHaveBeenCalled();
    expect(h.s.getFreshData()).toBeNull();
  });

  it("serializes once after output settles and getFreshData returns the data", async () => {
    const h = setup();

    h.s.notifyOutput();
    expect(h.s.getFreshData()).toBeNull();

    await h.advance(SETTLE_MS);
    expect(h.requestIdle).toHaveBeenCalledTimes(1);
    expect(h.s.getFreshData()).toBeNull();

    h.flushIdle();
    expect(h.serialize).toHaveBeenCalledTimes(1);
    expect(h.s.getFreshData()).toEqual({ data: "DATA1" });
  });

  it("notifyOutput after a serialize invalidates the cache and re-serializes, respecting minIntervalMs", async () => {
    const h = setup();

    h.s.notifyOutput();
    await h.advance(SETTLE_MS);
    h.flushIdle();
    expect(h.serialize).toHaveBeenCalledTimes(1);
    expect(h.s.getFreshData()).toEqual({ data: "DATA1" });

    h.s.notifyOutput();
    expect(h.s.getFreshData()).toBeNull();

    await h.advance(SETTLE_MS);
    expect(h.requestIdle).toHaveBeenCalledTimes(1);

    await h.advance(MIN_INTERVAL_MS - SETTLE_MS);
    expect(h.requestIdle).toHaveBeenCalledTimes(2);
    h.flushIdle();
    expect(h.serialize).toHaveBeenCalledTimes(2);
    expect(h.s.getFreshData()).toEqual({ data: "DATA2" });
  });

  it("notifyResize invalidates the cache", async () => {
    const h = setup();

    h.s.notifyOutput();
    await h.advance(SETTLE_MS);
    h.flushIdle();
    expect(h.s.getFreshData()).toEqual({ data: "DATA1" });

    h.s.notifyResize();
    expect(h.s.getFreshData()).toBeNull();

    await h.advance(MIN_INTERVAL_MS);
    h.flushIdle();
    expect(h.serialize).toHaveBeenCalledTimes(2);
    expect(h.s.getFreshData()).toEqual({ data: "DATA2" });
  });

  it("skips serialize on the alt screen at idle time (stays dirty), then serializes after leaving alt + new output", async () => {
    const h = setup();
    h.setAlt(true);

    h.s.notifyOutput();
    await h.advance(SETTLE_MS);
    expect(h.requestIdle).toHaveBeenCalledTimes(1);
    h.flushIdle();
    expect(h.serialize).not.toHaveBeenCalled();
    expect(h.s.getFreshData()).toBeNull();

    h.setAlt(false);
    h.s.notifyOutput();
    await h.advance(SETTLE_MS);
    h.flushIdle();
    expect(h.serialize).toHaveBeenCalledTimes(1);
    expect(h.s.getFreshData()).toEqual({ data: "DATA1" });
  });

  it("getFreshData returns null when isAlternateBuffer() is true even with a clean cache", async () => {
    const h = setup();

    h.s.notifyOutput();
    await h.advance(SETTLE_MS);
    h.flushIdle();
    expect(h.s.getFreshData()).toEqual({ data: "DATA1" });

    h.setAlt(true);
    expect(h.s.getFreshData()).toBeNull();

    h.setAlt(false);
    expect(h.s.getFreshData()).toEqual({ data: "DATA1" });
  });

  it("stays dirty when serialize throws and retries on a later settle (does not wedge)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const h = setup();
    h.serialize.mockImplementationOnce(() => {
      throw new Error("boom");
    });

    h.s.notifyOutput();
    await h.advance(SETTLE_MS);
    h.flushIdle();
    expect(h.serialize).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(h.s.getFreshData()).toBeNull();

    h.s.notifyOutput();
    await h.advance(SETTLE_MS);
    h.flushIdle();
    expect(h.serialize).toHaveBeenCalledTimes(2);
    expect(h.s.getFreshData()).toEqual({ data: "DATA2" });

    errorSpy.mockRestore();
  });

  it("skips serialize when isEnabled() is false at idle time, without rescheduling; re-enable + output self-heals", async () => {
    const h = setup();
    h.setEnabled(false);

    h.s.notifyOutput();
    await h.advance(SETTLE_MS);
    expect(h.requestIdle).toHaveBeenCalledTimes(1);
    h.flushIdle();
    expect(h.serialize).not.toHaveBeenCalled();
    expect(h.s.getFreshData()).toBeNull();

    expect(vi.getTimerCount()).toBe(0);
    await h.advance(MIN_INTERVAL_MS);
    expect(h.requestIdle).toHaveBeenCalledTimes(1);

    h.setEnabled(true);
    h.s.notifyOutput();
    await h.advance(SETTLE_MS);
    h.flushIdle();
    expect(h.serialize).toHaveBeenCalledTimes(1);
    expect(h.s.getFreshData()).toEqual({ data: "DATA1" });
  });

  it("defers a didTimeout idle slot at most twice, then serializes on the third", async () => {
    const h = setup();

    h.s.notifyOutput();
    await h.advance(SETTLE_MS);
    expect(h.requestIdle).toHaveBeenCalledTimes(1);

    h.flushIdle(true);
    expect(h.serialize).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    await h.advance(SETTLE_MS);
    expect(h.requestIdle).toHaveBeenCalledTimes(2);

    h.flushIdle(true);
    expect(h.serialize).not.toHaveBeenCalled();
    await h.advance(SETTLE_MS);
    expect(h.requestIdle).toHaveBeenCalledTimes(3);

    h.flushIdle(true);
    expect(h.serialize).toHaveBeenCalledTimes(1);
    expect(h.s.getFreshData()).toEqual({ data: "DATA1" });
  });

  it("a genuine (non-timeout) idle slot resets the defer counter", async () => {
    const h = setup();

    h.s.notifyOutput();
    await h.advance(SETTLE_MS);
    h.flushIdle(true);
    await h.advance(SETTLE_MS);
    h.flushIdle();
    expect(h.serialize).toHaveBeenCalledTimes(1);

    h.s.notifyOutput();
    await h.advance(MIN_INTERVAL_MS);
    h.flushIdle(true);
    expect(h.serialize).toHaveBeenCalledTimes(1);
    await h.advance(SETTLE_MS);
    h.flushIdle(true);
    expect(h.serialize).toHaveBeenCalledTimes(1);
    await h.advance(SETTLE_MS);
    h.flushIdle(true);
    expect(h.serialize).toHaveBeenCalledTimes(2);
  });

  it("notifyOutput does not stack settle timers (only one pending at a time)", () => {
    const h = setup();

    h.s.notifyOutput();
    h.s.notifyOutput();
    h.s.notifyOutput();
    h.s.notifyOutput();
    expect(vi.getTimerCount()).toBe(1);
  });

  it("dispose cancels a pending settle timer and idle callback (idempotent)", async () => {
    const h = setup();

    h.s.notifyOutput();
    expect(vi.getTimerCount()).toBe(1);
    h.s.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await h.advance(SETTLE_MS);
    expect(h.serialize).not.toHaveBeenCalled();

    const h2 = setup();
    h2.s.notifyOutput();
    await h2.advance(SETTLE_MS);
    expect(h2.hasIdle()).toBe(true);
    h2.s.dispose();
    expect(h2.cancelIdle).toHaveBeenCalledTimes(1);
    h2.flushIdle();
    expect(h2.serialize).not.toHaveBeenCalled();

    expect(() => {
      h2.s.dispose();
      h2.s.dispose();
    }).not.toThrow();
  });

  it("works via the requestIdleCallback→setTimeout fallback when requestIdle isn't injected", async () => {
    let clock = 0;
    let alt = false;
    const serialize = vi.fn(() => "FALLBACK");
    const s = createIdleScrollbackSerializer({
      serialize,
      isAlternateBuffer: () => alt,
      settleMs: SETTLE_MS,
      minIntervalMs: MIN_INTERVAL_MS,
      now: () => clock,
    });
    const advance = async (ms: number) => {
      clock += ms;
      await vi.advanceTimersByTimeAsync(ms);
    };

    s.notifyOutput();
    await advance(SETTLE_MS);
    expect(serialize).not.toHaveBeenCalled();
    await advance(200);
    expect(serialize).toHaveBeenCalledTimes(1);
    expect(s.getFreshData()).toEqual({ data: "FALLBACK" });

    s.dispose();
    void alt;
  });
});
