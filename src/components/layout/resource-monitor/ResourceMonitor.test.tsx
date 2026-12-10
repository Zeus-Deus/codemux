/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ResourceMetricsSnapshot } from "@/tauri/types";

// ── Mocks ──

let showResourceMonitor = true;

vi.mock("@/stores/synced-settings-store", () => ({
  useSyncedSettingsStore: vi.fn(() => showResourceMonitor),
  selectShowResourceMonitor: vi.fn(),
}));

const getResourceMetricsMock = vi.fn();
const activateWorkspaceMock = vi.fn();
const activateTerminalSessionMock = vi.fn();

vi.mock("@/tauri/commands", () => ({
  getResourceMetrics: () => getResourceMetricsMock(),
  activateWorkspace: (id: string) => activateWorkspaceMock(id),
  activateTerminalSession: (id: string) => activateTerminalSessionMock(id),
}));

const toastWarningMock = vi.fn();
const toastErrorMock = vi.fn();

vi.mock("@/lib/toast", () => ({
  toast: {
    warning: (...args: unknown[]) => toastWarningMock(...args),
    error: (...args: unknown[]) => toastErrorMock(...args),
  },
}));

import { ResourceMonitor, resetLowDiskNoticesForTests } from "./ResourceMonitor";

// ── Fixtures ──

function makeSnapshot(): ResourceMetricsSnapshot {
  return {
    app: {
      cpu: 12.5,
      memory: 480 * 1024 * 1024,
      main: { cpu: 8, memory: 300 * 1024 * 1024 },
      web_view: { cpu: 4, memory: 160 * 1024 * 1024 },
      other: { cpu: 0.5, memory: 20 * 1024 * 1024 },
    },
    workspaces: [
      {
        workspace_id: "ws-1",
        project_id: "/home/dev/codemux",
        project_name: "codemux",
        workspace_name: "feature-branch",
        cpu: 30,
        memory: 600 * 1024 * 1024,
        sessions: [
          {
            session_id: "sess-abc12345",
            pane_id: "pane-1",
            pid: 4242,
            title: "dev server",
            cpu: 30,
            memory: 600 * 1024 * 1024,
          },
        ],
      },
    ],
    host: {
      total_memory: 16 * 1024 * 1024 * 1024,
      free_memory: 8 * 1024 * 1024 * 1024,
      used_memory: 8 * 1024 * 1024 * 1024,
      memory_usage_percent: 50,
      cpu_core_count: 8,
      load_average_1m: 1.5,
    },
    disks: [
      {
        role: "app_data",
        total_bytes: 500 * 1024 * 1024 * 1024,
        available_bytes: 200 * 1024 * 1024 * 1024,
      },
    ],
    total_cpu: 42.5,
    total_memory: 1080 * 1024 * 1024,
    collected_at: 1_700_000_000_000,
  };
}

function renderMonitor(variant?: "ghost" | "outline" | "toolbar") {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, refetchInterval: false },
    },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ResourceMonitor variant={variant} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

// ── Tests ──

describe("ResourceMonitor", () => {
  beforeEach(() => {
    resetLowDiskNoticesForTests();
    showResourceMonitor = true;
    getResourceMetricsMock.mockReset();
    activateWorkspaceMock.mockReset();
    activateTerminalSessionMock.mockReset();
    getResourceMetricsMock.mockResolvedValue(makeSnapshot());
    activateWorkspaceMock.mockResolvedValue(undefined);
    activateTerminalSessionMock.mockResolvedValue(undefined);
  });

  // No `globals: true` in vite.config, so RTL's auto-cleanup never
  // registers — unmount explicitly so portaled popover content from
  // one test doesn't leak into the next.
  afterEach(() => {
    cleanup();
  });

  it("renders nothing when the setting is disabled", () => {
    showResourceMonitor = false;
    const { container } = renderMonitor();
    expect(container).toBeEmptyDOMElement();
    expect(getResourceMetricsMock).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, "ghost"],
    ["toolbar", "toolbar"],
  ] as const)("renders the trigger (variant: %s) with a 14px CPU glyph", (variant, expected) => {
    renderMonitor(variant);
    const trigger = screen.getByRole("button", { name: "Resource monitor" });
    expect(trigger).toHaveAttribute("data-variant", expected);
    // Regression: `size="icon-sm"` sets no `[&_svg]` size override, so
    // dropping the explicit class silently promoted the icon to the button
    // base's `size-4` — in the legacy title bar as well as the GUI one.
    expect(trigger.querySelector("svg")).toHaveClass("size-3.5");
  });

  it("opens the popover with the app + workspace breakdown, free disk space, and activatable sessions", async () => {
    renderMonitor();
    fireEvent.click(screen.getByRole("button", { name: "Resource monitor" }));

    expect(await screen.findByText("Resources")).toBeInTheDocument();
    // App + workspace breakdown appears once the async query resolves.
    expect(await screen.findByText("Codemux App")).toBeInTheDocument();
    // Project group, workspace, and session rows from the snapshot.
    expect(screen.getByText("codemux")).toBeInTheDocument();
    expect(screen.getByText("feature-branch")).toBeInTheDocument();

    // Room on the disk: no warning anywhere.
    const row = screen.getByTestId("resource-disk-app_data");
    expect(row).toHaveTextContent("Codemux data disk");
    expect(row).toHaveTextContent("200.00 GB free of 500.00 GB");
    expect(screen.queryByTestId("resource-monitor-disk-dot")).toBeNull();
    expect(toastWarningMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("dev server"));
    expect(activateTerminalSessionMock).toHaveBeenCalledWith("sess-abc12345");
  });

  it("flags a low disk on the trigger and in the popover", async () => {
    const snapshot = makeSnapshot();
    snapshot.disks = [
      {
        role: "app_data",
        total_bytes: 500 * 1024 * 1024 * 1024,
        // Below 1 GB: critical. The notifier's de-duplication is covered by
        // low-disk.test; this file only checks the toast fires.
        available_bytes: 512 * 1024 * 1024,
      },
    ];
    getResourceMetricsMock.mockResolvedValue(snapshot);

    renderMonitor();
    expect(
      await screen.findByTestId("resource-monitor-disk-dot"),
    ).toHaveClass("bg-bad");
    expect(toastErrorMock).toHaveBeenCalledWith(
      "Disk is almost full",
      expect.objectContaining({ id: "low-disk-app_data" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Resource monitor" }));
    expect(
      await screen.findByRole("img", { name: "Disk almost full" }),
    ).toBeInTheDocument();
  });

  it("shows an empty state when there are no terminal sessions", async () => {
    const snapshot = makeSnapshot();
    snapshot.workspaces = [];
    getResourceMetricsMock.mockResolvedValue(snapshot);

    renderMonitor();
    fireEvent.click(screen.getByRole("button", { name: "Resource monitor" }));

    expect(
      await screen.findByText("No active terminal sessions"),
    ).toBeInTheDocument();
  });
});
