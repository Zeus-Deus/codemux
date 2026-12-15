import { describe, it, expect, vi, beforeEach } from "vitest";

const mockGithubRateLimit = vi.fn();

vi.mock("@/tauri/commands", () => ({
  githubRateLimit: (...a: unknown[]) => mockGithubRateLimit(...a),
}));

import {
  DEFAULT_PAUSE_MS,
  MAX_PAUSE_MS,
  MIN_PAUSE_MS,
  _resetRateLimitGate,
  clearRateLimitPause,
  getPausedUntil,
  isRateLimitError,
  noteRateLimited,
  pauseUntil,
  subscribe,
} from "./pr-rate-limit";

const ROOT = "/home/dev/projects/codemux";
const NOW = 1_787_474_000_000;

beforeEach(() => {
  _resetRateLimitGate();
  mockGithubRateLimit.mockReset();
});

describe("isRateLimitError", () => {
  it("recognises every wording the host actually sends", () => {
    expect(
      isRateLimitError("GraphQL: API rate limit already exceeded for user ID 100132710."),
    ).toBe(true);
    expect(isRateLimitError("HTTP 403: API rate limit exceeded for user ID 1.")).toBe(true);
    expect(isRateLimitError("You have exceeded a secondary rate limit")).toBe(true);
  });

  it("leaves every other failure alone", () => {
    expect(isRateLimitError("could not resolve host github.com")).toBe(false);
    expect(isRateLimitError("gh: command not found")).toBe(false);
    expect(isRateLimitError("no pull requests match your search")).toBe(false);
    expect(isRateLimitError(null)).toBe(false);
    expect(isRateLimitError(undefined)).toBe(false);
  });
});

describe("pauseUntil", () => {
  it("waits until the host says the budget refills", () => {
    const reset = Math.floor(NOW / 1000) + 900;
    expect(pauseUntil(reset, NOW)).toBe(reset * 1000);
  });

  it("never resumes instantly on a reset that has already passed", () => {
    const past = Math.floor(NOW / 1000) - 300;
    expect(pauseUntil(past, NOW)).toBe(NOW + MIN_PAUSE_MS);
  });

  it("falls back to the default when the host said nothing", () => {
    expect(pauseUntil(0, NOW)).toBe(NOW + DEFAULT_PAUSE_MS);
  });

  it("never waits longer than the host's own window", () => {
    const absurd = Math.floor(NOW / 1000) + 86_400;
    expect(pauseUntil(absurd, NOW)).toBe(NOW + MAX_PAUSE_MS);
  });
});

describe("noteRateLimited", () => {
  it.each(["github.com", "git.enterprise.example"])(
    "honors the backend's exact cooldown for %s without inferring a secondary block",
    async (host) => {
      const now = Date.now();
      const reset = Math.floor(now / 1000) + 3700;
      mockGithubRateLimit.mockResolvedValue({ graphql_remaining: 500, graphql_reset: reset });
      await noteRateLimited(ROOT, now, `GitHub API rate limit: requests to ${host} paused until ${reset}`);
      expect(getPausedUntil()).toBe(reset * 1000);
      expect(mockGithubRateLimit).not.toHaveBeenCalled();
    },
  );

  it("does not shorten a backend cooldown when an earlier budget lookup settles", async () => {
    let release!: (value: unknown) => void;
    mockGithubRateLimit.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const now = Date.now();
    const reset = Math.floor(now / 1000) + 900;
    const pending = noteRateLimited(ROOT, now, "API rate limit exceeded");
    await noteRateLimited(ROOT, now + 1, `GitHub API rate limit: requests to github.com paused until ${reset}`);
    release({ graphql_remaining: 500, graphql_reset: reset });
    await pending;
    expect(getPausedUntil()).toBe(reset * 1000);
    expect(mockGithubRateLimit).toHaveBeenCalledTimes(1);
  });

  it("replaces a provisional five-minute pause with a shorter authoritative backend deadline", async () => {
    let release!: (value: unknown) => void;
    mockGithubRateLimit.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const now = Date.now();
    const reset = Math.floor(now / 1000) + 120;
    const pending = noteRateLimited(ROOT, now, "API rate limit exceeded");
    expect(getPausedUntil()).toBe(now + DEFAULT_PAUSE_MS);
    await noteRateLimited(ROOT, now + 1, `GitHub API rate limit: requests to github.com paused until ${reset}`);
    expect(getPausedUntil()).toBe(reset * 1000);
    release({ graphql_remaining: 0, graphql_reset: Math.floor(now / 1000) + 3600 });
    await pending;
    expect(getPausedUntil()).toBe(reset * 1000);
  });

  it("raises the gate before it asks how long for", async () => {
    let release!: (value: unknown) => void;
    mockGithubRateLimit.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    const pending = noteRateLimited(ROOT, NOW);
    expect(getPausedUntil()).toBe(NOW + DEFAULT_PAUSE_MS);

    const reset = Math.floor(Date.now() / 1000) + 600;
    release({ graphql_remaining: 0, graphql_reset: reset });
    await pending;
    expect(getPausedUntil()).toBe(reset * 1000);
  });

  it("waits the minimum, not the hour, when the budget still has headroom", async () => {
    const now = Date.now();
    mockGithubRateLimit.mockResolvedValue({
      graphql_remaining: 4_140,
      graphql_reset: Math.floor(now / 1000) + 3_000,
      core_remaining: 5_000,
      core_reset: Math.floor(now / 1000) + 3_000,
    });

    await noteRateLimited(ROOT);

    const paused = getPausedUntil();
    expect(paused).toBeGreaterThanOrEqual(now + MIN_PAUSE_MS);
    expect(paused).toBeLessThan(now + MIN_PAUSE_MS + 5_000);
  });

  it("does wait for the rollover when the hourly budget is the thing that ran out", async () => {
    const now = Date.now();
    const reset = Math.floor(now / 1000) + 1_800;
    mockGithubRateLimit.mockResolvedValue({
      graphql_remaining: 0,
      graphql_reset: reset,
      core_remaining: 5_000,
      core_reset: reset,
    });

    await noteRateLimited(ROOT);
    expect(getPausedUntil()).toBe(reset * 1000);
  });

  it("asks once however many roots were refused", async () => {
    mockGithubRateLimit.mockResolvedValue({
      graphql_remaining: 0,
      graphql_reset: Math.floor(NOW / 1000) + 600,
    });

    await noteRateLimited(ROOT, NOW);
    await noteRateLimited("/home/dev/projects/site", NOW);
    await noteRateLimited("/home/dev/projects/docs", NOW);

    expect(mockGithubRateLimit).toHaveBeenCalledTimes(1);
  });

  it("wakes its subscribers when the gate lifts", async () => {
    mockGithubRateLimit.mockResolvedValue({
      graphql_remaining: 0,
      graphql_reset: Math.floor(NOW / 1000) + 600,
    });
    const seen: number[] = [];
    const stop = subscribe(() => seen.push(getPausedUntil()));
    await noteRateLimited(ROOT, NOW);
    expect(seen[seen.length - 1]).toBeGreaterThan(0);
    clearRateLimitPause();
    stop();
    expect(seen[seen.length - 1]).toBe(0);
  });

  it("ignores a refusal no newer than the last one it acted on", async () => {
    mockGithubRateLimit.mockResolvedValue({
      graphql_remaining: 0,
      graphql_reset: Math.floor(NOW / 1000) + 600,
    });

    await noteRateLimited("/home/dev/projects/site", NOW + 5);
    clearRateLimitPause();
    expect(getPausedUntil()).toBe(0);

    await noteRateLimited(ROOT, NOW);
    expect(getPausedUntil()).toBe(0);
    await noteRateLimited("/home/dev/projects/site", NOW + 5);
    expect(getPausedUntil()).toBe(0);
    expect(mockGithubRateLimit).toHaveBeenCalledTimes(1);

    await noteRateLimited(ROOT, NOW + 6);
    expect(getPausedUntil()).toBeGreaterThan(0);
    expect(mockGithubRateLimit).toHaveBeenCalledTimes(2);
  });

  it("remembers a refusal it declined to act on", async () => {
    mockGithubRateLimit.mockResolvedValue({
      graphql_remaining: 0,
      graphql_reset: Math.floor(NOW / 1000) + 600,
    });

    await noteRateLimited(ROOT, NOW);
    await noteRateLimited("/home/dev/projects/site", NOW + 5);
    clearRateLimitPause();

    await noteRateLimited("/home/dev/projects/site", NOW + 5);
    expect(getPausedUntil()).toBe(0);
    expect(mockGithubRateLimit).toHaveBeenCalledTimes(1);
  });

  it("keeps the default when the host will not say", async () => {
    mockGithubRateLimit.mockRejectedValue("gh exited 1");
    await noteRateLimited(ROOT, NOW);
    expect(getPausedUntil()).toBe(NOW + DEFAULT_PAUSE_MS);
  });
});
