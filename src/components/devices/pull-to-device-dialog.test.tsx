/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

import type { WorkspaceSyncView, AdoptionPreview } from "@/tauri/commands";

// ── Mocks ───────────────────────────────────────────────────────

const mockPreview = vi.fn<
  (serverId: string) => Promise<AdoptionPreview>
>();
const mockAdopt = vi.fn<(serverId: string) => Promise<unknown>>();
const mockAdoptClone = vi.fn<(serverId: string) => Promise<unknown>>();
const mockActivate = vi.fn();
const mockPushToHost = vi.fn();

vi.mock("@/tauri/commands", () => ({
  workspacesAdoptionPreview: (id: string) => mockPreview(id),
  workspacesAdoptSynced: (id: string) => mockAdopt(id),
  workspacesAdoptViaClone: (id: string) => mockAdoptClone(id),
  workspacePushToHost: (...args: unknown[]) => {
    mockPushToHost(...args);
    return Promise.resolve({ ok: true, message: "" });
  },
  activateWorkspace: (id: string) => {
    mockActivate(id);
    return Promise.resolve();
  },
}));

vi.mock("@/stores/hosts-store", () => ({
  useHostsStore: vi.fn((selector: (s: unknown) => unknown) =>
    selector({ hosts: [] }),
  ),
}));

// Only the hook's projection is faked; the real selectors and `getState` stay,
// because the activation helper reads both.
vi.mock("@/stores/app-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/app-store")>();
  return {
    ...actual,
    useAppStore: Object.assign(
      vi.fn((selector: (s: unknown) => unknown) =>
        selector({
          setWorkspacePushPullInFlight: vi.fn(),
          setWorkspacePushPullError: vi.fn(),
        }),
      ),
      { getState: actual.useAppStore.getState },
    ),
  };
});

vi.mock("@/stores/ui-store", () => ({
  useUIStore: vi.fn((selector: (s: unknown) => unknown) =>
    selector({
      setShowDevices: vi.fn(),
    }),
  ),
}));

vi.mock("@/stores/workspaces-sync-store", () => ({
  useWorkspacesSyncStore: vi.fn((selector: (s: unknown) => unknown) =>
    selector({
      refresh: () => Promise.resolve(),
    }),
  ),
}));

vi.mock("@/lib/toast", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

import { PullToDeviceDialog } from "./pull-to-device-dialog";

function makeSyncRow(
  overrides?: Partial<WorkspaceSyncView>,
): WorkspaceSyncView {
  return {
    id: 1,
    server_id: "42",
    workspace_id: null,
    title: "codemux/feature-x",
    host_server_id: "7",
    project_path: "/home/zeus/projects/codemux",
    project_remote: "git@github.com:Zeus-Deus/codemux.git",
    git_branch: "feature-x",
    git_head_sha: null,
    project_uid: null,
    workspace_kind: null,
    default_branch: null,
    origin_path: null,
    created_at: "2026-05-20T10:00:00Z",
    updated_at: "2026-05-20T10:00:00Z",
    dirty: false,
    ...overrides,
  };
}

function makePreview(
  overrides?: Partial<AdoptionPreview>,
): AdoptionPreview {
  return {
    can_host_adopt: true,
    can_clone_adopt: true,
    host_configured: true,
    host_label: "homedesk",
    project_already_cloned_at: null,
    suggested_path: "/home/zeus/.codemux/worktrees/codemux/feature-x",
    is_path_in_use: false,
    already_adopted_workspace_id: null,
    same_branch_project_exists_at: null,
    ...overrides,
  };
}

const NO_HOST: Partial<AdoptionPreview> = {
  can_host_adopt: false,
  host_configured: false,
  host_label: null,
};
const LANDING_PATH = "/home/zeus/.codemux/worktrees/codemux/feature-x";

function openDialog(
  preview: Partial<AdoptionPreview> = {},
  row: Partial<WorkspaceSyncView> = {},
  onOpenChange: (open: boolean) => void = () => {},
) {
  mockPreview.mockResolvedValue(makePreview(preview));
  return render(
    <PullToDeviceDialog syncRow={makeSyncRow(row)} onOpenChange={onOpenChange} />,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  try {
    localStorage.clear();
  } catch {
    /* test env may not have localStorage */
  }
});

describe("PullToDeviceDialog", () => {
  beforeEach(() => {
    mockPreview.mockReset();
    mockAdopt.mockReset();
    mockAdoptClone.mockReset();
    mockActivate.mockReset();
    mockPushToHost.mockReset();
  });

  it("does not render when syncRow is null", () => {
    const { container } = render(
      <PullToDeviceDialog syncRow={null} onOpenChange={() => {}} />,
    );
    expect(container.firstChild).toBeNull();
    expect(mockPreview).not.toHaveBeenCalled();
  });

  it("renders the host-backed summary when preview returns can_host_adopt", async () => {
    openDialog();
    await waitFor(() => expect(mockPreview).toHaveBeenCalledWith("42"));
    // Radix Dialog portals content to document.body — use `screen`
    // rather than the container returned by `render`.
    await waitFor(() =>
      expect(screen.getAllByText(/homedesk/).length).toBeGreaterThan(0),
    );
    expect(screen.getByText("feature-x")).toBeInTheDocument();
    expect(screen.getByText(LANDING_PATH)).toBeInTheDocument();
    // "What this does" should be pre-expanded on first pull
    // (localStorage flag absent).
    expect(
      screen.getByText(/Copies the workspace files from/i),
    ).toBeInTheDocument();
    expect(screen.queryByText("Pull workspace")).toBeInTheDocument();
  });

  it("renders 'configure the device first' when host isn't on this device and no clone fallback applies", async () => {
    // Force clone-fallback OFF so the host-not-configured block is the
    // variant rendered (the dialog picks clone over host-not-configured
    // when project_remote is set).
    openDialog({ ...NO_HOST, can_clone_adopt: false });
    await waitFor(() =>
      expect(
        screen.getByText(/haven't configured here yet/i),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText("Pull workspace")).toBeNull();
  });

  it("renders 'path in use' when the suggested path collides with a local workspace", async () => {
    openDialog({ is_path_in_use: true });
    await waitFor(() =>
      expect(screen.getByText(/already using/i)).toBeInTheDocument(),
    );
    expect(screen.queryByText("Pull workspace")).toBeNull();
  });

  it("blocks Pull and points at the existing workspace when same branch+project is already open here", async () => {
    // The cross-machine conflict guard: another local workspace on
    // this device is already on the same branch of (heuristically)
    // the same project. Pulling would silently create a parallel
    // copy of work — so the dialog must NOT show the Pull button and
    // must offer to open the existing local workspace instead.
    openDialog({ same_branch_project_exists_at: "workspace-local-77" });
    await waitFor(() =>
      expect(
        screen.getByText(/already have this branch open on this device/i),
      ).toBeInTheDocument(),
    );
    expect(
      screen.getByText(/create a parallel copy of work/i),
    ).toBeInTheDocument();
    expect(screen.queryByText("Pull workspace")).toBeNull();
    fireEvent.click(screen.getByText("Open the existing workspace"));
    expect(mockActivate).toHaveBeenCalledWith("workspace-local-77");
  });

  it("offers 'Open it' when the row is already adopted on this device", async () => {
    openDialog({ already_adopted_workspace_id: "workspace-42" });
    await waitFor(() =>
      expect(
        screen.getByText(/already pulled this workspace/i),
      ).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByText("Open it"));
    expect(mockActivate).toHaveBeenCalledWith("workspace-42");
  });

  it("calls workspacesAdoptSynced and closes the dialog on submit", async () => {
    mockAdopt.mockResolvedValue({
      workspace_id: "workspace-99",
      worktree_path: LANDING_PATH,
      message: "Workspace pulled back from homedesk",
    });
    const onOpenChange = vi.fn();
    openDialog({}, {}, onOpenChange);
    await waitFor(() => expect(screen.getByText("Pull workspace")).toBeInTheDocument());

    fireEvent.click(screen.getByText("Pull workspace"));

    // The dialog closes immediately (optimistic).
    expect(onOpenChange).toHaveBeenCalledWith(false);
    await waitFor(() => expect(mockAdopt).toHaveBeenCalledWith("42"));
  });

  it("collapses 'What this does' on subsequent pulls once the flag is set", async () => {
    try {
      localStorage.setItem("codemux.workspaces.firstPullDone.default", "1");
    } catch {
      // skip if localStorage unavailable
    }
    openDialog();
    // The landing path only renders in the host-backed form variant.
    await waitFor(() =>
      expect(screen.getByText(LANDING_PATH)).toBeInTheDocument(),
    );
    expect(screen.queryByText(/Copies the workspace files from/i)).toBeNull();
    expect(screen.getByText("What this does")).toBeInTheDocument();
  });

  // ── Phase-3 clone-fallback variant ───────────────────────────

  it("offers the clone fallback without a shared host and submits through workspacesAdoptViaClone", async () => {
    mockAdoptClone.mockResolvedValue({
      workspace_id: "workspace-cloned",
      worktree_path: LANDING_PATH,
      message: "Cloned",
    });
    openDialog({ ...NO_HOST, can_clone_adopt: true }, { host_server_id: null });
    await waitFor(() =>
      expect(
        screen.getByText(/We'll clone it from git/i),
      ).toBeInTheDocument(),
    );
    expect(
      screen.getByText(
        /Uncommitted work on the other device will NOT come over/i,
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByText("Clone and open"));
    await waitFor(() =>
      expect(mockAdoptClone).toHaveBeenCalledWith("42"),
    );
    expect(mockAdopt).not.toHaveBeenCalled();
  });

  it("renders the no-options block when neither host_configured nor can_clone_adopt", async () => {
    openDialog(
      { ...NO_HOST, can_clone_adopt: false },
      { host_server_id: null, project_remote: null },
    );
    await waitFor(() =>
      expect(
        screen.getByText(/no shared host, no git remote URL/i),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText("Pull workspace")).toBeNull();
    expect(screen.queryByText("Clone and open")).toBeNull();
  });
});
