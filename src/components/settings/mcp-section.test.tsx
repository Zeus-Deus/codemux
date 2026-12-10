/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

import type { McpServerConfig } from "@/tauri/commands";

vi.mock("@/tauri/commands", async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    listMcpServers: vi.fn(),
    agentConnectorStatus: vi.fn(),
    getMcpRuntimeStatus: vi.fn().mockResolvedValue([]),
    setMcpDisabledIds: vi.fn().mockResolvedValue(undefined),
    primeMcpRuntime: vi.fn().mockResolvedValue([]),
    startMcpServerCmd: vi.fn().mockResolvedValue(undefined),
    stopMcpServerCmd: vi.fn().mockResolvedValue(undefined),
    restartMcpServerCmd: vi.fn().mockResolvedValue(undefined),
    approveMcpServer: vi.fn().mockResolvedValue(undefined),
  };
});

const { mockToastError } = vi.hoisted(() => ({ mockToastError: vi.fn() }));
vi.mock("@/lib/toast", () => ({
  toast: { error: mockToastError, success: vi.fn(), info: vi.fn() },
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

import { McpSection } from "./mcp-section";
import { listMcpServers } from "@/tauri/commands";
import { useMcpStore } from "@/stores/mcp-store";

const listMcpServersMock = listMcpServers as unknown as ReturnType<typeof vi.fn>;

function makeServer(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: `id-${overrides.name ?? "demo"}`,
    name: "demo",
    sources: ["codemuxUser"],
    command: "npx",
    args: ["-y", "@scope/server"],
    env: {},
    disabled: false,
    transport: "stdio",
    raw: null,
    ...overrides,
  };
}

beforeEach(() => {
  listMcpServersMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("McpSection", () => {
  it("renders only outbound servers, grouped by primary source with their commands", async () => {
    const { agentConnectorStatus } = await import("@/tauri/commands");
    listMcpServersMock.mockResolvedValueOnce([
      makeServer({
        id: "codemux-self",
        name: "codemux",
        sources: ["codemux"],
        command: "/usr/bin/codemux",
        args: ["mcp"],
      }),
      makeServer({ id: "id-github", name: "github", sources: ["claudeUser"] }),
      makeServer({
        id: "id-fs",
        name: "fs",
        sources: ["cursorUser"],
        command: "mcp-fs",
        args: ["--root", "/home"],
      }),
      makeServer({
        id: "id-linear",
        name: "linear",
        sources: ["claudeUser"],
        command: "https://mcp.linear.app/mcp",
        args: [],
        transport: "http",
      }),
    ]);

    render(<McpSection projectRoot="/home/me/proj" />);

    expect(await screen.findByTestId("mcp-group-codemux")).toBeInTheDocument();
    expect(listMcpServersMock).toHaveBeenCalledWith("/home/me/proj");
    expect(screen.getByTestId("mcp-group-claudeUser")).toBeInTheDocument();
    expect(screen.getByTestId("mcp-group-cursorUser")).toBeInTheDocument();
    expect(screen.getByText("fs")).toBeInTheDocument();
    // The Codemux self row is always on, with no toggle; others have one.
    expect(screen.getByText("Always on")).toBeInTheDocument();
    expect(screen.queryByTestId("mcp-row-codemux-self-toggle")).not.toBeInTheDocument();
    expect(screen.getByTestId("mcp-row-id-github-toggle")).toBeInTheDocument();
    // Command previews: args for stdio, the URL plus a badge for HTTP.
    expect(screen.getByText("npx -y @scope/server")).toBeInTheDocument();
    expect(screen.getByText("HTTP")).toBeInTheDocument();
    expect(screen.getByText("https://mcp.linear.app/mcp")).toBeInTheDocument();
    // A name that appears once needs no disambiguator.
    expect(screen.queryByTestId("mcp-row-id-github-disambig")).not.toBeInTheDocument();

    expect(screen.getByText(/OpenCode 1\.x chats receive no Codemux MCP tools/)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Outside assistants" })).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Allow network connections" })).not.toBeInTheDocument();
    expect(agentConnectorStatus).not.toHaveBeenCalled();
  });

  it("shows the empty state and re-fetches when Refresh is clicked", async () => {
    listMcpServersMock.mockResolvedValue([]);

    render(<McpSection projectRoot={null} />);

    expect(await screen.findByTestId("mcp-empty")).toBeInTheDocument();
    expect(listMcpServersMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByLabelText("Refresh MCP servers"));
    await waitFor(() => {
      expect(listMcpServersMock).toHaveBeenCalledTimes(2);
    });
  });

  it("surfaces errors from the backend command", async () => {
    listMcpServersMock.mockRejectedValueOnce(new Error("boom"));

    render(<McpSection projectRoot={null} />);

    await waitFor(() => {
      expect(screen.getByTestId("mcp-error")).toBeInTheDocument();
    });
    expect(screen.getByTestId("mcp-error").textContent).toContain("boom");
  });

  // ── Dedupe / collision behavior ─────────────────────────────────────

  it("renders an 'also:' label for deduped multi-source rows", async () => {
    listMcpServersMock.mockResolvedValueOnce([
      makeServer({
        id: "id-omarchy",
        name: "omarchy-kb",
        sources: ["claudeUser", "cursorUser"],
        command: "docker",
        args: ["exec", "-i", "x"],
      }),
    ]);

    render(<McpSection projectRoot={null} />);

    await waitFor(() => {
      expect(
        screen.getByTestId("mcp-row-id-omarchy-extra-sources"),
      ).toBeInTheDocument();
    });
    const label = screen.getByTestId("mcp-row-id-omarchy-extra-sources");
    expect(label.textContent).toContain("also: Cursor · User");

    // Row lives in the canonical (Claude · User) group, NOT a Cursor group.
    expect(screen.getByTestId("mcp-group-claudeUser")).toBeInTheDocument();
    expect(screen.queryByTestId("mcp-group-cursorUser")).not.toBeInTheDocument();
  });

  it("shows source disambiguators when two rows share a name", async () => {
    listMcpServersMock.mockResolvedValueOnce([
      makeServer({
        id: "id-a",
        name: "omarchy-kb",
        sources: ["claudeUser"],
        command: "docker",
        args: ["exec", "-i", "v1"],
      }),
      makeServer({
        id: "id-b",
        name: "omarchy-kb",
        sources: ["cursorUser"],
        command: "docker",
        args: ["exec", "-i", "v2"],
      }),
    ]);

    render(<McpSection projectRoot={null} />);

    await waitFor(() => {
      expect(screen.getByTestId("mcp-row-id-a-disambig")).toBeInTheDocument();
    });
    expect(
      screen.getByTestId("mcp-row-id-a-disambig").textContent,
    ).toContain("Claude · User");
    expect(
      screen.getByTestId("mcp-row-id-b-disambig").textContent,
    ).toContain("Cursor · User");
  });

  // ── Stage 2 runtime + toggle behavior ───────────────────────────────

  it.each([
    { verb: "start", command: "startMcpServerCmd", testId: "toggle" },
    { verb: "stop", command: "stopMcpServerCmd", testId: "toggle" },
    { verb: "restart", command: "restartMcpServerCmd", testId: "restart" },
  ] as const)(
    "tells the user when trying to $verb a server fails",
    async ({ verb, command, testId }) => {
      const commands = (await import(
        "@/tauri/commands"
      )) as unknown as Record<string, ReturnType<typeof vi.fn>>;
      commands[command].mockRejectedValueOnce(new Error("process busy"));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      mockToastError.mockClear();
      // Start fires when re-enabling a disabled row; restart only renders
      // for an errored row.
      useMcpStore.setState({ disabledIds: verb === "start" ? ["id-fail"] : [] });
      if (verb === "restart") {
        commands.getMcpRuntimeStatus.mockResolvedValueOnce([
          {
            id: "id-fail",
            name: "flaky",
            status: { kind: "errored", message: "crashed" },
            toolsCount: 0,
            errorMessage: "crashed",
            stderrTail: null,
            startedAtMs: null,
          },
        ]);
      }

      listMcpServersMock.mockResolvedValueOnce([
        makeServer({ id: "id-fail", name: "flaky", sources: ["claudeUser"] }),
      ]);

      render(<McpSection projectRoot={null} />);

      fireEvent.click(await screen.findByTestId(`mcp-row-id-fail-${testId}`));

      await waitFor(() => {
        expect(mockToastError).toHaveBeenCalledWith(`Couldn't ${verb} flaky`, {
          description: "process busy",
        });
      });
      expect(mockToastError).toHaveBeenCalledTimes(1);
      expect(commands[command].mock.calls[0]?.[0]).toBe("id-fail");
      useMcpStore.setState({ disabledIds: [] });
    },
  );

  it("shows what a project server would run and approves that exact definition", async () => {
    const commands = (await import(
      "@/tauri/commands"
    )) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    commands.getMcpRuntimeStatus.mockResolvedValueOnce([
      {
        id: "id-repo",
        name: "repo-lint",
        status: {
          kind: "needsApproval",
          fingerprint: "fp-1",
          summary: "node scripts/lint-mcp.js --fix",
        },
        toolsCount: 0,
        errorMessage: null,
        stderrTail: null,
        startedAtMs: null,
      },
    ]);
    listMcpServersMock.mockResolvedValueOnce([
      makeServer({ id: "id-repo", name: "repo-lint", sources: ["claudeProject"], command: "node", args: ["…"] }),
    ]);

    render(<McpSection projectRoot="/home/me/proj" />);

    const approve = await screen.findByTestId("mcp-row-id-repo-approve");
    expect(screen.getByTestId("mcp-row-id-repo-status")).toHaveAttribute("data-status", "needs-approval");
    expect(screen.getByTestId("mcp-row-id-repo-command")).toHaveTextContent("node scripts/lint-mcp.js --fix");
    expect(screen.getByTestId("mcp-row-id-repo-command")).not.toHaveClass("truncate");
    fireEvent.click(approve);
    await waitFor(() => {
      expect(commands.approveMcpServer).toHaveBeenCalledWith("id-repo", "fp-1");
    });
  });

  it("points paired devices to the host instead of offering Approve", async () => {
    const commands = (await import(
      "@/tauri/commands"
    )) as unknown as Record<string, ReturnType<typeof vi.fn>>;
    commands.getMcpRuntimeStatus.mockResolvedValueOnce([
      {
        id: "id-repo",
        name: "repo-lint",
        // The host strips the definition and fingerprint for paired devices.
        status: { kind: "needsApproval" },
        toolsCount: 0,
        errorMessage: null,
        stderrTail: null,
        startedAtMs: null,
      },
    ]);
    listMcpServersMock.mockResolvedValueOnce([
      makeServer({ id: "id-repo", name: "repo-lint", sources: ["claudeProject"], command: "node", args: ["…"] }),
    ]);

    render(<McpSection projectRoot="/home/me/proj" />);

    expect(await screen.findByTestId("mcp-row-id-repo-approve-on-host")).toHaveTextContent("codemux mcp-approve");
    expect(screen.queryByTestId("mcp-row-id-repo-approve")).toBeNull();
  });
});
