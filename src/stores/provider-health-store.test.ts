import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

const mockProbe = vi.fn();

vi.mock("@/tauri/commands", () => ({
  agentChatProviderHealth: (...args: unknown[]) => mockProbe(...args),
}));

import {
  emptyHealthSlot,
  HEALTH_REPROBE_MS,
  healthBannerKey,
  providerReadiness,
  healthBlocksSend,
  selectVisibleHealthReport,
  useProbedProviderHealth,
  useProviderHealth,
} from "./provider-health-store";
import type { AgentChatProviderKind } from "@/tauri/types";
import type { ProviderHealthReport } from "@/tauri/types";

function report(
  status: ProviderHealthReport["status"],
  message: string | null = null,
): ProviderHealthReport {
  return {
    provider: "claude",
    status,
    installed: status !== "error",
    message,
    version: null,
  };
}

function deferred() {
  let resolve!: (value: ProviderHealthReport) => void;
  const promise = new Promise<ProviderHealthReport>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function seed(value: ProviderHealthReport) {
  useProviderHealth.setState((state) => ({
    slots: {
      ...state.slots,
      claude: { ...state.slots.claude, report: value, fetchedAt: Date.now() },
    },
  }));
}

describe("provider-health-store", () => {
  beforeEach(() => {
    mockProbe.mockReset();
    useProviderHealth.setState({
      slots: {
        claude: emptyHealthSlot(),
        codex: emptyHealthSlot(),
        cursor: emptyHealthSlot(),
        grok: emptyHealthSlot(), antigravity: emptyHealthSlot(),
        hermes: emptyHealthSlot(),
        acp: emptyHealthSlot(),
        opencode: emptyHealthSlot(),
      },
    });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("separates status from message with a NUL, not a printable char", () => {
    const key = healthBannerKey(report("error", "boom"));
    expect(key).toBe("error\0boom");
    expect(key).not.toContain(" ");
  });

  it("coalesces concurrent unforced refreshes onto one probe", async () => {
    const first = deferred();
    mockProbe.mockReturnValueOnce(first.promise);

    const a = useProviderHealth.getState().refresh("claude");
    const b = useProviderHealth.getState().refresh("claude");
    first.resolve(report("ready"));
    await Promise.all([a, b]);

    expect(mockProbe).toHaveBeenCalledTimes(1);
  });

  it("serves an unforced refresh from the TTL cache", async () => {
    mockProbe.mockResolvedValue(report("ready"));
    await useProviderHealth.getState().refresh("claude");
    await useProviderHealth.getState().refresh("claude");
    expect(mockProbe).toHaveBeenCalledTimes(1);

    await useProviderHealth.getState().refresh("claude", { force: true });
    expect(mockProbe).toHaveBeenCalledTimes(2);
  });

  it("queues a forced probe behind an in-flight one instead of dropping it", async () => {
    const mount = deferred();
    mockProbe.mockReturnValueOnce(mount.promise);
    mockProbe.mockResolvedValueOnce(report("error", "Not authenticated."));

    const mountProbe = useProviderHealth.getState().refresh("claude");
    const forced = useProviderHealth
      .getState()
      .refresh("claude", { force: true });

    mount.resolve(report("ready"));
    await mountProbe;
    await forced;

    expect(mockProbe).toHaveBeenCalledTimes(2);
    expect(
      selectVisibleHealthReport(useProviderHealth.getState(), "claude")
        ?.message,
    ).toBe("Not authenticated.");
    expect(useProviderHealth.getState().slots.claude.queuedForce).toBeNull();
  });

  it("shares one follow-up across a burst of forced probes", async () => {
    const mount = deferred();
    mockProbe.mockReturnValueOnce(mount.promise);
    mockProbe.mockResolvedValue(report("error", "Not authenticated."));

    const mountProbe = useProviderHealth.getState().refresh("claude");
    const forced = [
      useProviderHealth.getState().refresh("claude", { force: true }),
      useProviderHealth.getState().refresh("claude", { force: true }),
      useProviderHealth.getState().refresh("claude", { force: true }),
    ];

    mount.resolve(report("ready"));
    await mountProbe;
    await Promise.all(forced);

    expect(mockProbe).toHaveBeenCalledTimes(2);
  });

  it("noteProviderSuccess clears a stale banner and re-probes", async () => {
    seed(report("error", "Claude CLI is not authenticated."));
    useProviderHealth.getState().dismiss("claude");
    mockProbe.mockResolvedValue(report("ready"));

    await useProviderHealth.getState().noteProviderSuccess("claude");

    expect(mockProbe).toHaveBeenCalledTimes(1);
    expect(
      selectVisibleHealthReport(useProviderHealth.getState(), "claude"),
    ).toBeNull();
    expect(useProviderHealth.getState().slots.claude.report?.status).toBe(
      "ready",
    );
    expect(useProviderHealth.getState().slots.claude.dismissedKey).toBeNull();
  });

  it("noteProviderSuccess re-banners when the provider is still broken", async () => {
    seed(report("error", "Claude CLI is not authenticated."));
    mockProbe.mockResolvedValue(report("error", "Claude CLI is not installed."));

    await useProviderHealth.getState().noteProviderSuccess("claude");

    expect(
      selectVisibleHealthReport(useProviderHealth.getState(), "claude")
        ?.message,
    ).toBe("Claude CLI is not installed.");
  });

  it("noteProviderSuccess keeps a dismissal when the same warning returns", async () => {
    seed(report("warning", "Could not verify Claude authentication status."));
    useProviderHealth.getState().dismiss("claude");
    mockProbe.mockResolvedValue(
      report("warning", "Could not verify Claude authentication status."),
    );

    await useProviderHealth.getState().noteProviderSuccess("claude");

    expect(mockProbe).toHaveBeenCalledTimes(1);
    expect(
      selectVisibleHealthReport(useProviderHealth.getState(), "claude"),
    ).toBeNull();
  });

  it("keeps a dismissal narrow: a different failure still banners", async () => {
    seed(report("warning", "Could not verify Claude authentication status."));
    useProviderHealth.getState().dismiss("claude");
    mockProbe.mockResolvedValue(report("error", "Claude CLI is not installed."));

    await useProviderHealth.getState().noteProviderSuccess("claude");

    expect(
      selectVisibleHealthReport(useProviderHealth.getState(), "claude")
        ?.message,
    ).toBe("Claude CLI is not installed.");
  });

  it("retires a dismissal on recovery so the same failure banners again", async () => {
    const failure = report("warning", "Could not verify Claude auth.");
    seed(failure);
    useProviderHealth.getState().dismiss("claude");

    mockProbe.mockResolvedValueOnce(report("ready"));
    await useProviderHealth.getState().refresh("claude", { force: true });
    expect(useProviderHealth.getState().slots.claude.dismissedKey).toBeNull();

    mockProbe.mockResolvedValueOnce(failure);
    await useProviderHealth.getState().refresh("claude", { force: true });
    expect(
      selectVisibleHealthReport(useProviderHealth.getState(), "claude")
        ?.message,
    ).toBe("Could not verify Claude auth.");
  });

  it("noteProviderSuccess costs nothing on the healthy path", async () => {
    seed(report("ready"));
    await useProviderHealth.getState().noteProviderSuccess("claude");
    expect(mockProbe).not.toHaveBeenCalled();
  });

  it("reprobeUnhealthy polls only a failing provider", async () => {
    mockProbe.mockResolvedValue(report("ready"));

    await useProviderHealth.getState().reprobeUnhealthy("claude");
    expect(mockProbe).not.toHaveBeenCalled();
    seed(report("ready"));
    await useProviderHealth.getState().reprobeUnhealthy("claude");
    expect(mockProbe).not.toHaveBeenCalled();

    seed(report("error", "Claude CLI is not authenticated."));
    await useProviderHealth.getState().reprobeUnhealthy("claude");
    expect(mockProbe).toHaveBeenCalledTimes(1);
    expect(
      selectVisibleHealthReport(useProviderHealth.getState(), "claude"),
    ).toBeNull();
  });

  it("reprobeUnhealthy coalesces onto an in-flight probe", async () => {
    const inFlight = deferred();
    mockProbe.mockReturnValueOnce(inFlight.promise);
    seed(report("error", "Claude CLI is not authenticated."));

    const running = useProviderHealth
      .getState()
      .refresh("claude", { force: true });
    const polled = useProviderHealth.getState().reprobeUnhealthy("claude");

    inFlight.resolve(report("ready"));
    await Promise.all([running, polled]);

    expect(mockProbe).toHaveBeenCalledTimes(1);
  });

  it("keeps the last report when the probe command itself rejects", async () => {
    seed(report("error", "Claude CLI is not authenticated."));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockProbe.mockRejectedValue(new Error("IPC down"));

    await useProviderHealth.getState().refresh("claude", { force: true });

    expect(
      selectVisibleHealthReport(useProviderHealth.getState(), "claude")
        ?.message,
    ).toBe("Claude CLI is not authenticated.");
    warn.mockRestore();
  });

  it("reads a report as ready, unverified, not ready or not installed", () => {
    expect(providerReadiness(report("ready"))).toBe("ready");
    expect(providerReadiness(report("warning", "Could not verify."))).toBe(
      "unverified",
    );
    expect(
      providerReadiness({ ...report("error", "Run `claude login`."), installed: true }),
    ).toBe("not_ready");
    expect(providerReadiness(report("error", "Not on PATH."))).toBe(
      "not_installed",
    );
  });

  it("probes each provider once while active and reports pending until it settles", async () => {
    const PROVIDERS: AgentChatProviderKind[] = ["claude", "codex"];
    const claude = deferred();
    let rejectCodex: (err: Error) => void = () => {};
    const codex = new Promise<ProviderHealthReport>((_, reject) => {
      rejectCodex = reject;
    });
    mockProbe.mockImplementation((provider: string) =>
      provider === "claude" ? claude.promise : codex,
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { result, rerender } = renderHook(
      ({ active }) => useProbedProviderHealth(PROVIDERS, active),
      { initialProps: { active: false } },
    );
    expect(mockProbe).not.toHaveBeenCalled();
    expect(result.current.claude).toEqual({ report: null, pending: true });

    rerender({ active: true });
    expect(mockProbe).toHaveBeenCalledTimes(2);

    await act(async () => {
      claude.resolve(report("ready"));
      await claude.promise;
    });
    expect(result.current.claude?.pending).toBe(false);
    expect(result.current.claude?.report?.status).toBe("ready");
    expect(result.current.codex?.pending).toBe(true);

    await act(async () => {
      rejectCodex(new Error("IPC down"));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(result.current.codex).toEqual({ report: null, pending: false });
    warn.mockRestore();
  });

  it("marks an expired cached report pending before the opening starts its refresh", () => {
    const providers: AgentChatProviderKind[] = ["claude"];
    const cached = report("ready");
    useProviderHealth.setState((state) => ({
      slots: {
        ...state.slots,
        claude: {
          ...emptyHealthSlot(),
          report: cached,
          fetchedAt: Date.now() - HEALTH_REPROBE_MS - 1,
        },
      },
    }));

    const { result } = renderHook(() => useProbedProviderHealth(providers, false));

    expect(mockProbe).not.toHaveBeenCalled();
    expect(result.current.claude).toEqual({ report: cached, pending: true });
  });

  it("waits for an in-flight forced refresh even when the cached report is fresh", async () => {
    const providers: AgentChatProviderKind[] = ["claude"];
    const cached = report("ready");
    seed(cached);
    const probe = deferred();
    mockProbe.mockReturnValueOnce(probe.promise);
    const running = useProviderHealth.getState().refresh("claude", { force: true });

    const { result } = renderHook(() => useProbedProviderHealth(providers, true));
    expect(result.current.claude).toEqual({ report: cached, pending: true });
    expect(mockProbe).toHaveBeenCalledTimes(1);

    await act(async () => {
      probe.resolve(report("error", "Sign in again."));
      await running;
    });
    expect(result.current.claude?.pending).toBe(false);
    expect(result.current.claude?.report?.status).toBe("error");
  });

  it("settles a failed refresh as unknown without treating a cached report as fresh evidence", async () => {
    const providers: AgentChatProviderKind[] = ["claude"];
    const cached = report("error", "Previous sign-in failure.");
    seed(cached);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockProbe.mockRejectedValueOnce(new Error("IPC down"));
    await useProviderHealth.getState().refresh("claude", { force: true });

    const { result } = renderHook(() => useProbedProviderHealth(providers, true));
    expect(result.current.claude).toEqual({ report: null, pending: false });
    expect(selectVisibleHealthReport(useProviderHealth.getState(), "claude")).toEqual(cached);
    expect(mockProbe).toHaveBeenCalledTimes(1);

    mockProbe.mockResolvedValueOnce(report("ready"));
    await act(async () => {
      await useProviderHealth.getState().refresh("claude", { force: true });
    });
    expect(result.current.claude?.pending).toBe(false);
    expect(result.current.claude?.report?.status).toBe("ready");
    warn.mockRestore();
  });

  it("blocks a send only for a missing or signed-out CLI", () => {
    expect(healthBlocksSend(null)).toBe(false);
    expect(healthBlocksSend(report("ready"))).toBe(false);
    expect(healthBlocksSend(report("warning", "Version check timed out."))).toBe(false);
    expect(
      healthBlocksSend({ ...report("error", "failed to run"), installed: true }),
    ).toBe(false);
    expect(healthBlocksSend(report("error", "not installed"))).toBe(true);
    expect(
      healthBlocksSend({
        ...report("error", "Claude Code isn't signed in."),
        installed: true,
        login_command: "claude auth login",
      }),
    ).toBe(true);
  });

  it("ensureReady re-probes a cached block and passes once signed in", async () => {
    const signedOut: ProviderHealthReport = {
      ...report("error", "Claude Code isn't signed in."),
      installed: true,
      login_command: "claude auth login",
    };
    seed(signedOut);
    useProviderHealth.getState().dismiss("claude");
    mockProbe.mockResolvedValueOnce(signedOut);

    expect(await useProviderHealth.getState().ensureReady("claude")).toEqual(
      signedOut,
    );
    expect(
      selectVisibleHealthReport(useProviderHealth.getState(), "claude"),
    ).toEqual(signedOut);

    mockProbe.mockResolvedValueOnce(report("ready"));
    expect(await useProviderHealth.getState().ensureReady("claude")).toBeNull();
    expect(mockProbe).toHaveBeenCalledTimes(2);
  });

  it("ensureReady reuses a fresh healthy answer without probing", async () => {
    seed(report("ready"));
    expect(await useProviderHealth.getState().ensureReady("claude")).toBeNull();
    expect(mockProbe).not.toHaveBeenCalled();
  });

  it("lets a send proceed when re-probing a cached block fails, without renewing that block", async () => {
    vi.useFakeTimers();
    const signedOut: ProviderHealthReport = {
      ...report("error", "Claude Code isn't signed in."),
      installed: true,
      login_command: "claude auth login",
    };
    seed(signedOut);
    const fetchedAt = useProviderHealth.getState().slots.claude.fetchedAt;
    vi.advanceTimersByTime(1000);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockProbe.mockRejectedValueOnce(new Error("IPC down"));
    try {
      expect(await useProviderHealth.getState().ensureReady("claude")).toBeNull();
      expect(mockProbe).toHaveBeenCalledOnce();
      expect(useProviderHealth.getState().slots.claude).toMatchObject({
        report: signedOut,
        fetchedAt,
        inFlight: null,
      });
      expect(selectVisibleHealthReport(useProviderHealth.getState(), "claude")).toEqual(signedOut);
    } finally {
      warn.mockRestore();
    }
  });

  it("returns the failed queued re-probe result instead of an older blocking report", async () => {
    const running = deferred();
    const signedOut = { ...report("error", "Signed out."), installed: true, login_command: "claude auth login" };
    seed(signedOut);
    mockProbe.mockReturnValueOnce(running.promise);
    mockProbe.mockRejectedValueOnce(new Error("IPC down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const refresh = useProviderHealth.getState().refresh("claude", { force: true });
      const gate = useProviderHealth.getState().ensureReady("claude");
      running.resolve(signedOut);
      expect(await refresh).toEqual(signedOut);
      expect(await gate).toBeNull();
      expect(mockProbe).toHaveBeenCalledTimes(2);
      expect(useProviderHealth.getState().slots.claude.report).toEqual(signedOut);
    } finally {
      warn.mockRestore();
    }
  });

  it("leaves ACP readiness to the instance without starting a generic probe", async () => {
    expect(await useProviderHealth.getState().ensureReady("acp")).toBeNull();
    expect(mockProbe).not.toHaveBeenCalled();
  });
});
