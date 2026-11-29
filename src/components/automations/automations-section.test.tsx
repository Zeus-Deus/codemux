/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { ProviderHealthReport } from "@/tauri/types";
import {
  emptyHealthSlot,
  HEALTH_REPROBE_MS,
  useProviderHealth,
} from "@/stores/provider-health-store";
import { AutomationsSection } from "./automations-section";

const { probe } = vi.hoisted(() => ({ probe: vi.fn() }));

vi.mock("@/tauri/commands", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/tauri/commands")>(),
  agentChatProviderHealth: probe,
  automationsList: vi.fn().mockResolvedValue([]),
  hostsList: vi.fn().mockResolvedValue([]),
  automationsCheckRepoAccess: vi.fn().mockResolvedValue({ ok: true }),
}));

function report(
  provider: "claude" | "codex",
  status: ProviderHealthReport["status"],
  installed = true,
): ProviderHealthReport {
  return { provider, status, installed, message: null, version: null };
}

function deferred() {
  let resolve!: (value: ProviderHealthReport) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<ProviderHealthReport>((r, fail) => {
    resolve = r;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function agentTrigger() {
  return screen.getAllByRole("combobox").find((element) =>
    /^(Claude Code|Codex)$/.test(element.textContent ?? ""),
  )!;
}

describe("automation agent defaults", () => {
  beforeEach(() => {
    probe.mockReset();
    const fetchedAt = Date.now() - HEALTH_REPROBE_MS - 1;
    useProviderHealth.setState((state) => ({
      slots: {
        ...state.slots,
        claude: { ...emptyHealthSlot(), report: report("claude", "ready"), fetchedAt },
        codex: { ...emptyHealthSlot(), report: report("codex", "error", false), fetchedAt },
      },
    }));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  async function openForm(expectedProbes = 2) {
    const claude = deferred();
    const codex = deferred();
    probe.mockImplementation((provider: string) =>
      provider === "claude" ? claude.promise : codex.promise,
    );
    const user = userEvent.setup();
    render(<AutomationsSection />);
    await user.click(await screen.findByRole("button", { name: "New automation" }));
    expect(probe).toHaveBeenCalledTimes(expectedProbes);
    return { claude, codex, user };
  }

  async function settle(claude: ReturnType<typeof deferred>, codex: ReturnType<typeof deferred>) {
    await act(async () => {
      claude.resolve(report("claude", "error"));
      await claude.promise;
    });
    expect(agentTrigger()).toHaveTextContent("Claude Code");
    await act(async () => {
      codex.resolve(report("codex", "ready"));
      await codex.promise;
    });
  }

  it("waits for expired cached reports to refresh before choosing a ready agent", async () => {
    const { claude, codex } = await openForm();
    expect(screen.getByTestId("automation-agent-readiness")).toHaveAttribute("data-readiness", "checking");
    await settle(claude, codex);

    expect(agentTrigger()).toHaveTextContent("Codex");
    expect(screen.getByTestId("automation-agent-readiness")).toHaveAttribute("data-readiness", "ready");
  });

  it("preserves an explicit agent choice when the expired reports finish refreshing", async () => {
    const { claude, codex, user } = await openForm();
    await user.click(agentTrigger());
    await user.click(await screen.findByRole("option", { name: "Codex" }));
    await user.click(agentTrigger());
    await user.click(await screen.findByRole("option", { name: "Claude Code" }));

    await settle(claude, codex);

    expect(agentTrigger()).toHaveTextContent("Claude Code");
    expect(screen.getByTestId("automation-agent-readiness")).toHaveAttribute("data-readiness", "not_ready");
  });

  it("chooses from fresh answers after a refresh fails instead of trusting the old ready report", async () => {
    const { claude, codex } = await openForm();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await act(async () => {
      claude.reject(new Error("IPC down"));
      codex.resolve(report("codex", "ready"));
      await Promise.allSettled([claude.promise, codex.promise]);
    });

    expect(agentTrigger()).toHaveTextContent("Codex");
    expect(screen.getByTestId("automation-agent-readiness")).toHaveAttribute("data-readiness", "ready");
    warn.mockRestore();
  });

  it("refreshes a cache that expires while another opening probe is outstanding", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const openedAt = Date.now();
    useProviderHealth.setState((state) => ({
      slots: {
        ...state.slots,
        claude: {
          ...emptyHealthSlot(),
          report: report("claude", "error", false),
          fetchedAt: openedAt - HEALTH_REPROBE_MS + 1,
        },
        codex: emptyHealthSlot(),
      },
    }));
    const { claude, codex } = await openForm(1);
    expect(probe).toHaveBeenCalledWith("codex");

    vi.setSystemTime(openedAt + 2);
    await act(async () => {
      codex.resolve(report("codex", "ready"));
      await codex.promise;
    });
    expect(probe).toHaveBeenCalledWith("claude");

    await act(async () => {
      claude.resolve(report("claude", "error", false));
      await claude.promise;
    });
    expect(agentTrigger()).toHaveTextContent("Codex");
    expect(screen.getByTestId("automation-agent-readiness")).toHaveAttribute("data-readiness", "ready");
  });

  it("a webhook trigger drops the schedule and pins the run to this machine", async () => {
    const { claude, codex, user } = await openForm();
    await settle(claude, codex);
    expect(screen.getByText("Schedule")).toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: "On a webhook" }));

    expect(screen.getByRole("radio", { name: "On a webhook" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByText("Schedule")).not.toBeInTheDocument();
    expect(screen.queryByText("Timezone")).not.toBeInTheDocument();
    expect(screen.getByText(/Webhooks arrive at this machine/)).toBeInTheDocument();
    expect(screen.getByText(/\{\{body\.path\}\}/)).toBeInTheDocument();
  });
});

describe("Escape on the automations page", () => {
  beforeEach(() => {
    probe.mockReset();
    probe.mockResolvedValue(report("claude", "ready"));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  async function openForm() {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<AutomationsSection onClose={onClose} />);
    await user.click(await screen.findByRole("button", { name: "New automation" }));
    return { onClose, user };
  }

  it("leaves the page when the form holds no input", async () => {
    const confirm = vi.spyOn(window, "confirm");
    const { onClose, user } = await openForm();
    (document.activeElement as HTMLElement | null)?.blur();
    await user.keyboard("{Escape}");
    expect(confirm).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("leaves the key to the field being typed into", async () => {
    const { onClose, user } = await openForm();
    await user.type(screen.getByLabelText("Name"), "Nightly sweep");
    await user.keyboard("{Escape}");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("asks before discarding unsaved input, and stays when declined", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { onClose, user } = await openForm();
    await user.type(screen.getByLabelText("Name"), "Nightly sweep");
    (document.activeElement as HTMLElement | null)?.blur();

    await user.keyboard("{Escape}");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Name")).toHaveValue("Nightly sweep");

    confirm.mockReturnValue(true);
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
