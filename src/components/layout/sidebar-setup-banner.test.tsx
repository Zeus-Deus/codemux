/// <reference types="@testing-library/jest-dom/vitest" />
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mockDbGetUiState = vi.fn();
const mockDbSetUiState = vi.fn().mockResolvedValue(undefined);
const mockGetProjectScripts = vi.fn();
const mockGetWorkspaceConfig = vi.fn();

vi.mock("@/tauri/commands", () => ({
  dbGetUiState: (...args: unknown[]) => mockDbGetUiState(...args),
  dbSetUiState: (...args: unknown[]) => mockDbSetUiState(...args),
  getProjectScripts: (...args: unknown[]) => mockGetProjectScripts(...args),
  getWorkspaceConfig: (...args: unknown[]) => mockGetWorkspaceConfig(...args),
}));

const mockSetShowSettings = vi.fn();

vi.mock("@/stores/ui-store", () => ({
  useUIStore: vi.fn((selector: (s: Record<string, unknown>) => unknown) => {
    const state = {
      setShowSettings: mockSetShowSettings,
    };
    return selector(state);
  }),
}));

let mockAppState: Record<string, unknown> | null = null;
let mockHomeDir: string | null = null;

vi.mock("@/stores/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/stores/app-store")>(),
  useAppStore: vi.fn((selector: (s: Record<string, unknown>) => unknown) => {
    return selector({ appState: mockAppState, homeDir: mockHomeDir });
  }),
  useHomeDir: vi.fn(() => mockHomeDir),
}));

// The banner now reads the sidebar collapse state to hide itself in the
// icon rail. These tests render it outside a SidebarProvider, so stub the
// hook to the expanded state (where the banner's own visibility logic applies).
vi.mock("@/components/ui/sidebar", () => ({
  useSidebar: () => ({ state: "expanded" }),
}));

import { SidebarSetupBanner } from "./sidebar-setup-banner";

function flushPromises() {
  return act(() => new Promise((r) => setTimeout(r, 0)));
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  mockDbGetUiState.mockResolvedValue(null);
  mockGetProjectScripts.mockResolvedValue(null);
  mockGetWorkspaceConfig.mockResolvedValue(null);
  mockHomeDir = null;
  mockAppState = {
    active_workspace_id: "ws-1",
    workspaces: [
      {
        workspace_id: "ws-1",
        project_root: "/home/user/myapp",
        worktree_path: "/tmp/wt-1",
      },
    ],
  };
});

function setWorkspace(ws: { workspace_id?: string; project_root: string | null; worktree_path: string | null }) {
  const workspace = { workspace_id: "ws-1", ...ws };
  mockAppState = { active_workspace_id: workspace.workspace_id, workspaces: [workspace] };
}

describe("SidebarSetupBanner", () => {
  it("shows for a worktree without scripts, reads the project's state, and opens settings", async () => {
    render(<SidebarSetupBanner />);
    await flushPromises();
    expect(mockDbGetUiState).toHaveBeenCalledWith(
      "setup-banner-dismissed:/home/user/myapp",
    );
    expect(mockGetProjectScripts).toHaveBeenCalledWith("/home/user/myapp");

    // One quiet row: the whole label is the Configure button, with the
    // dismiss × beside it in the same row.
    const configure = screen.getByRole("button", {
      name: "Add setup scripts for myapp",
    });
    expect(screen.getByRole("button", { name: "Dismiss setup tip" }).parentElement)
      .toBe(configure.parentElement);
    expect(configure).toHaveAttribute(
      "title",
      expect.stringMatching(/Automate workspace setup/),
    );

    await userEvent.click(configure);
    expect(mockSetShowSettings).toHaveBeenCalledWith(true, "projects");
  });

  it("shows banner when only the repository file has scripts", async () => {
    mockGetWorkspaceConfig.mockResolvedValue({
      setup: ["npm install"],
      teardown: [],
      run: null,
      worktree_includes: [],
    });
    render(<SidebarSetupBanner />);
    await flushPromises();
    expect(screen.getByText(/Add setup scripts/)).toBeInTheDocument();
  });

  it("shows banner for non-worktree workspaces with matching project", async () => {
    setWorkspace({ project_root: "/home/user/myapp", worktree_path: null });
    render(<SidebarSetupBanner />);
    await flushPromises();
    expect(screen.getByText("Add setup scripts for myapp")).toBeInTheDocument();
  });

  // A "New agent" chat that materialises in the home dir creates a workspace
  // whose project_root IS the home dir. The setup-scripts affordance is
  // project-specific, so without the homeDir guard the banner would treat
  // $HOME as a project literally named after the user's home folder.
  it.each([
    { name: "no project root", ws: { project_root: null, worktree_path: "/tmp/wt-1" } },
    { name: "a home-rooted workspace (project_root === $HOME)", ws: { workspace_id: "ws-home", project_root: "/home/user", worktree_path: null } },
  ])("hides for $name", async ({ ws }) => {
    mockHomeDir = "/home/user";
    setWorkspace(ws);
    render(<SidebarSetupBanner />);
    await flushPromises();
    expect(screen.queryByText(/Add setup scripts/)).not.toBeInTheDocument();
  });

  it("dismiss persists under the project's key", async () => {
    render(<SidebarSetupBanner />);
    await flushPromises();
    await userEvent.click(screen.getByRole("button", { name: "Dismiss setup tip" }));
    expect(mockDbSetUiState).toHaveBeenCalledWith(
      "setup-banner-dismissed:/home/user/myapp",
      "true",
    );
  });
});
