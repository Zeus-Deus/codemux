import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pollWhileVisible } from "./poll-while-visible";

describe("pollWhileVisible", () => {
  let visibility: DocumentVisibilityState = "visible";
  const setVisibility = (next: DocumentVisibilityState) => {
    visibility = next;
    document.dispatchEvent(new Event("visibilitychange"));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("pauses while hidden and catches up once when shown again", () => {
    const poll = vi.fn();
    const stop = pollWhileVisible(poll, 1_000);
    expect(poll).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(poll).toHaveBeenCalledTimes(2);

    setVisibility("hidden");
    vi.advanceTimersByTime(10_000);
    expect(poll).toHaveBeenCalledTimes(2);

    setVisibility("visible");
    expect(poll).toHaveBeenCalledTimes(3);
    stop();
  });

  it("stops polling and listening once stopped", () => {
    const poll = vi.fn();
    pollWhileVisible(poll, 1_000)();
    vi.advanceTimersByTime(5_000);
    setVisibility("visible");
    expect(poll).not.toHaveBeenCalled();
  });
});
