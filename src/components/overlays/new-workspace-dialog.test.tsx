/// <reference types="@testing-library/jest-dom/vitest" />
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import { act, cleanup, render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import { NewWorkspaceDialog, branchNameError } from "./new-workspace-dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useAppStore } from "@/stores/app-store";
import { useUIStore } from "@/stores/ui-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { PartialPresetLaunchError } from "@/lib/partial-preset-launch";
import type {
  AppStateSnapshot,
  ProviderChatCapabilities,
} from "@/tauri/types";

// ── Mock Tauri commands ──

vi.mock("@/tauri/commands", () => ({
  listBranches: vi.fn().mockResolvedValue([]),
  listBranchesDetailed: vi.fn().mockResolvedValue([]),
  checkIsGitRepo: vi.fn().mockResolvedValue(true),
  gitFetchPrune: vi.fn().mockResolvedValue(undefined),
  listWorktrees: vi.fn().mockResolvedValue([]),
  getGitBranchInfo: vi
    .fn()
    .mockResolvedValue({ branch: "main", ahead: 0, behind: 0 }),
  getPresets: vi.fn().mockResolvedValue({
    presets: [
      {
        id: "builtin-claude",
        name: "Claude",
        description: null,
        commands: ["claude --dangerously-skip-permissions"],
        working_directory: null,
        launch_mode: "NewTab",
        icon: null,
        pinned: true,
        is_builtin: true,
        auto_run_on_workspace: false,
        auto_run_on_new_tab: false,
        kind: "cli",
      },
    ],
  }),
  pickFolderDialog: vi.fn().mockResolvedValue(null),
  createWorkspace: vi.fn().mockResolvedValue("ws-new"),
  createEmptyWorkspace: vi.fn().mockResolvedValue("ws-new"),
  createTab: vi.fn().mockResolvedValue("tab-created"),
  createWorktreeWorkspaceResult: vi
    .fn()
    .mockResolvedValue({ workspaceId: "ws-new", cwd: null, adopted: false, initialTabId: "tab-default" }),
  importWorktreeWorkspace: vi.fn().mockResolvedValue("ws-new"),
  activateWorkspace: vi.fn().mockResolvedValue(undefined),
  activateTab: vi.fn().mockResolvedValue(undefined),
  getAppState: vi.fn().mockResolvedValue({
    workspaces: [{ workspace_id: "ws-new", tabs: [{ tab_id: "tab-default", kind: "terminal" }] }],
  }),
  renameWorkspace: vi.fn().mockResolvedValue(undefined),
  applyPreset: vi.fn().mockResolvedValue(undefined),
  dbAddRecentProject: vi.fn().mockResolvedValue(undefined),
  dbGetRecentProjects: vi.fn().mockResolvedValue([]),
  dbGetUiState: vi.fn().mockResolvedValue(null),
  generateBranchName: vi.fn().mockResolvedValue("fix-login-bug"),
  generateWorkspaceTitle: vi.fn().mockResolvedValue("Fix Login Bug"),
  generateRandomBranchName: vi.fn().mockResolvedValue("swift-bolt"),
  checkProviderAuth: vi.fn().mockResolvedValue({
    kind: "unknown",
    supported: false,
    installed: false,
    authenticated: false,
    username: null,
  }),
  listPullRequests: vi.fn().mockResolvedValue([]),
  pickFilesDialog: vi.fn().mockResolvedValue([]),
  pasteClipboardImageToFile: vi.fn(),
  suggestIssueBranchName: vi.fn().mockResolvedValue("feature/92-backend-endpoints"),
  linkWorkspaceIssue: vi.fn().mockResolvedValue(undefined),
  listGithubIssues: vi.fn().mockResolvedValue([]),
  getGithubIssue: vi.fn().mockResolvedValue({
    number: 92, title: "Backend endpoints", state: "Open",
    labels: ["enhancement"], assignees: ["zeus"],
    url: "https://github.com/u/r/issues/92",
    body: "Implement the backend endpoints.",
  }),
  getGithubIssueByPath: vi.fn().mockResolvedValue({
    number: 92, title: "Backend endpoints", state: "Open",
    labels: ["enhancement"], assignees: ["zeus"],
    url: "https://github.com/u/r/issues/92",
    body: "Implement the backend endpoints.",
  }),
  // The ProjectPicker groups projects through the shared hosts store.
  hostsList: vi.fn().mockResolvedValue([]),
  // Added when the dialog started seeding `baseBranch` from
  // `useDefaultBranch(projectDir)`. The hook calls `getDefaultBranch`
  // unconditionally on every project change — without a mock here, the
  // module-level promise rejects with the Tauri `invoke` bridge being
  // undefined under jsdom and crashes every dialog test.
  getDefaultBranch: vi.fn().mockResolvedValue("main"),
  // The dialog calls this on mount via the Gemini lazy-init hook.
  // Resolved to an empty array so the store sees a successful response
  // but the dialog (using GEMINI_MODELS as a paper backstop) is
  // unaffected for tests that don't exercise the Gemini path.
  listLaunchGeminiModels: vi.fn().mockResolvedValue([]),
  listChatProviderCapabilities: vi.fn().mockResolvedValue({
    models: [],
    effort_granularity: "per_session",
    effort_label_map: {},
    permission_modes: [],
    default_permission_mode: null,
    permission_granularity: "per_session",
  }),
  agentChatProviderHealth: vi.fn().mockResolvedValue({
    provider: "claude",
    status: "ready",
    installed: true,
    message: null,
    version: null,
  }),
}));

vi.mock("@/lib/toast", () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
}));

import {
  listBranches,
  checkIsGitRepo,
  gitFetchPrune,
  getGitBranchInfo,
  createWorktreeWorkspaceResult,
  activateWorkspace,
  activateTab,
  getAppState,
  renameWorkspace,
  generateBranchName,
  generateRandomBranchName,
  pasteClipboardImageToFile,
  getDefaultBranch,
  getPresets,
  listChatProviderCapabilities,
  createWorkspace,
  createEmptyWorkspace,
  createTab,
  applyPreset,
  listBranchesDetailed,
  listWorktrees,
  importWorktreeWorkspace,
} from "@/tauri/commands";
import {
  _defaultBranchCache,
  _defaultBranchInFlight,
} from "@/components/layout/default-branch-cache";
import { toast } from "@/lib/toast";
import {
  _resetProviderCapabilityIntentForTests,
  useProviderCapabilities,
} from "@/stores/provider-capabilities-store";

function makeCaps(
  modelId: string,
  effortLevels: string[] = [],
): ProviderChatCapabilities {
  return {
    models: [
      {
        id: modelId,
        label: modelId,
        description: null,
        effort_levels: effortLevels,
        default_effort: null,
        prompt_injected_effort_levels: [],
        context_window_options: [],
        supports_adaptive_thinking: false,
        supports_thinking_toggle: false,
        supports_fast_mode: false,
        supports_images: false,
        sub_provider: null,
        is_free: false,
      },
    ],
    effort_granularity: "per_session",
    effort_label_map: {},
    permission_modes: [],
    default_permission_mode: null,
    permission_granularity: "per_session",
  };
}

// ── Helpers ──

interface WsOverrides {
  workspace_id?: string;
  cwd?: string;
  git_branch?: string;
  project_root?: string | null;
  worktree_path?: string | null;
}

function makeWs(overrides: WsOverrides = {}) {
  return {
    workspace_id: overrides.workspace_id ?? "ws-1",
    title: "Test",
    workspace_type: "standard" as const,
    cwd: overrides.cwd ?? "/path/to/project",
    git_branch: overrides.git_branch ?? "main",
    git_ahead: 0,
    git_behind: 0,
    git_additions: 0,
    git_deletions: 0,
    git_changed_files: 0,
    notification_count: 0,
    notifications_muted: false,
    latest_agent_state: null,
    worktree_path: overrides.worktree_path ?? null,
    project_root: overrides.project_root ?? null,
    pr_number: null,
    pr_state: null,
    pr_url: null,
    linked_issue: null,
    tabs: [],
    active_tab_id: "",
    active_surface_id: "",
    surfaces: [],
  };
}

function setAppState(cwd: string, extraWorkspaces: WsOverrides[] = []) {
  const primary = makeWs({ workspace_id: "ws-1", cwd, project_root: cwd });
  const extras = extraWorkspaces.map((o, i) =>
    makeWs({ workspace_id: `ws-extra-${i}`, ...o }),
  );
  useAppStore.setState({
    appState: {
      schema_version: 1,
      active_workspace_id: "ws-1",
      workspaces: [primary, ...extras],
      terminal_sessions: [],
      browser_sessions: [],
      agent_browser_sessions: [],
      notifications: [],
      detected_ports: [],
      pane_statuses: {},
      persistence: {
        schema_version: 1,
        stores_layout_metadata: true,
        stores_terminal_metadata: true,
        stores_live_process_state: false,
      },
      config: {} as AppStateSnapshot["config"],
    },
  });
}

function renderDialog(open: boolean, onOpenChange = vi.fn()) {
  return render(
    <TooltipProvider>
      <NewWorkspaceDialog open={open} onOpenChange={onOpenChange} />
    </TooltipProvider>,
  );
}

// ── Tests ──

// Vitest globals are off, so Testing Library's auto-cleanup never runs.
// Without this, every earlier test's dialog stays mounted and keeps
// reacting to shared mocks, which made later tests slow and flaky on CI.
afterEach(cleanup);

beforeEach(() => {
  vi.clearAllMocks();
  (listChatProviderCapabilities as Mock).mockResolvedValue(
    makeCaps("claude-sonnet-4-6", ["high"]),
  );
  _resetProviderCapabilityIntentForTests();
  useProviderCapabilities.setState({
    claude: null,
    codex: null,
    cursor: null,
    opencode: null,
    claudeError: null,
    codexError: null,
    cursorError: null,
    opencodeError: null,
    loadedProviders: {},
  });
  (checkIsGitRepo as Mock).mockResolvedValue(true);
  (listBranches as Mock).mockResolvedValue([]);
  (gitFetchPrune as Mock).mockResolvedValue(undefined);
  (listBranchesDetailed as Mock).mockResolvedValue([]);
  (listWorktrees as Mock).mockResolvedValue([]);
  (importWorktreeWorkspace as Mock).mockResolvedValue("ws-new");
  (getDefaultBranch as Mock).mockResolvedValue("main");
  (getGitBranchInfo as Mock).mockResolvedValue({
    branch: "main",
    ahead: 0,
    behind: 0,
  });
  (createWorktreeWorkspaceResult as Mock).mockResolvedValue({
    workspaceId: "ws-new",
    cwd: null,
    adopted: false,
    initialTabId: "tab-default",
  });
  // useDefaultBranch keeps a module-level cache so the same project_root
  // only fetches once per session. Clear it between tests so a previous
  // case's resolved value doesn't pre-populate the next dialog and
  // short-circuit the auto-adoption effect we want to exercise.
  _defaultBranchCache.clear();
  _defaultBranchInFlight.clear();
  useUIStore.setState({
    showNewWorkspaceDialog: false,
    newWorkspaceProjectDir: null,
    newWorkspaceDraft: null,
    pendingWorkspaces: [],
    lastSelectedAgentId: null,
    lastModelSelections: {},
  });
  useChatDraftStore.setState({ draftsById: {}, activeDraftId: null });
});

describe("NewWorkspaceDialog", () => {
  it("renders prompt textarea as the main element", async () => {
    setAppState("/path/to/project");
    renderDialog(true);

    await waitFor(() => {
      // Radix Dialog renders two copies — check at least one exists
      const els = screen.getAllByPlaceholderText("What do you want to do?");
      expect(els.length).toBeGreaterThan(0);
    });
  });

  it("renders workspace name and branch name inputs", async () => {
    setAppState("/path/to/project");
    renderDialog(true);

    await waitFor(() => {
      expect(
        screen.getAllByPlaceholderText("Workspace name (optional)").length,
      ).toBeGreaterThan(0);
      expect(
        screen.getAllByPlaceholderText("branch name").length,
      ).toBeGreaterThan(0);
    });
  });

  it("renders Create button", async () => {
    setAppState("/path/to/project");
    renderDialog(true);

    await waitFor(() => {
      const buttons = screen.getAllByRole("button", { name: /Create/i });
      expect(buttons.length).toBeGreaterThan(0);
    });
  });

  it("creates on this device only — no device picker", async () => {
    // Picking a device here used to only label a local workspace as
    // remote; threads on a device start from the new-thread composer.
    setAppState("/path/to/project");
    renderDialog(true);
    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: /Create/i }).length).toBeGreaterThan(0);
    });
    expect(screen.queryByRole("button", { name: /^Device:/ })).toBeNull();
  });

  it("shows Ctrl+Enter hint", async () => {
    setAppState("/path/to/project");
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    const keycap = within(dialog).getByText("Ctrl+Enter");
    expect(keycap.tagName).toBe("KBD");
    // The key sits right before the create button it triggers.
    expect(keycap.nextElementSibling).toBe(within(dialog).getByRole("button", { name: "Create" }));
  });

  it("fetches branches for the project directory", async () => {
    setAppState("/path/to/projectA");
    (listBranches as Mock).mockResolvedValue(["main", "dev"]);

    renderDialog(true);

    await waitFor(() => {
      expect(listBranches).toHaveBeenCalledWith("/path/to/projectA", false);
      expect(listBranches).toHaveBeenCalledWith("/path/to/projectA", true);
    });
  });

  it("re-fetches branches when dialog reopens", async () => {
    setAppState("/path/to/projectA");
    (listBranches as Mock).mockResolvedValue(["main"]);

    const { rerender } = render(
      <TooltipProvider>
        <NewWorkspaceDialog open={true} onOpenChange={vi.fn()} />
      </TooltipProvider>,
    );

    // Local + remote listing right away, then again after the fetch lands.
    await waitFor(() => {
      expect(listBranches).toHaveBeenCalledTimes(4);
    });

    rerender(
      <TooltipProvider>
        <NewWorkspaceDialog open={false} onOpenChange={vi.fn()} />
      </TooltipProvider>,
    );

    vi.clearAllMocks();
    (checkIsGitRepo as Mock).mockResolvedValue(true);
    (listBranches as Mock).mockResolvedValue(["main", "new-branch"]);

    rerender(
      <TooltipProvider>
        <NewWorkspaceDialog open={true} onOpenChange={vi.fn()} />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(listBranches).toHaveBeenCalledTimes(4);
    });
  });
});

describe("Provider capability intent", () => {
  // This legacy suite retains Radix portals between cases, so select the most
  // recently mounted dialog explicitly while exercising a deferred catalog.
  it("paints a cached model catalog while refreshing it on launch intent", async () => {
    (getPresets as Mock).mockResolvedValueOnce({
      presets: [
        {
          id: "builtin-claude",
          name: "Claude",
          description: null,
          commands: ["claude --dangerously-skip-permissions"],
          working_directory: null,
          launch_mode: "NewTab",
          icon: null,
          pinned: true,
          is_builtin: true,
          auto_run_on_workspace: false,
          auto_run_on_new_tab: false,
          kind: "cli",
        },
      ],
    });
    useProviderCapabilities.setState({ claude: makeCaps("claude-cached") });
    useUIStore.setState({
      lastModelSelections: {
        claude: {
          model: "claude-cached",
          reasoning: null,
          context: null,
        },
      },
    });
    let resolveRefresh!: (caps: ProviderChatCapabilities) => void;
    (listChatProviderCapabilities as Mock).mockImplementationOnce(
      () =>
        new Promise<ProviderChatCapabilities>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    setAppState("/path/to/project");

    renderDialog(true);

    const dialogs = await screen.findAllByRole("dialog");
    const dialog = dialogs[dialogs.length - 1]!;
    const modelButton = await within(dialog).findByRole("button", {
      name: "Select model",
    });
    expect(modelButton).toHaveTextContent("claude-cached");
    await waitFor(() =>
      expect(listChatProviderCapabilities).toHaveBeenCalledWith("claude"),
    );

    resolveRefresh(makeCaps("claude-live"));
    await waitFor(() =>
      expect(
        useProviderCapabilities.getState().claude?.models[0]?.id,
      ).toBe("claude-live"),
    );
  });
});

describe("Submit flow", () => {
  it("closes dialog immediately on submit (optimistic)", async () => {
    setAppState("/path/to/project");
    const onOpenChange = vi.fn();
    renderDialog(true, onOpenChange);

    await waitFor(() => {
      expect(
        screen.getAllByRole("button", { name: /Create/i }).length,
      ).toBeGreaterThan(0);
    });

    // Click the first Create button (Radix renders duplicates)
    fireEvent.click(screen.getAllByRole("button", { name: /Create/i })[0]);

    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });

  it("generates random branch name when no prompt or branch provided", async () => {
    setAppState("/path/to/project");
    renderDialog(true);

    await waitFor(() => {
      expect(
        screen.getAllByRole("button", { name: /Create/i }).length,
      ).toBeGreaterThan(0);
    });

    fireEvent.click(screen.getAllByRole("button", { name: /Create/i })[0]);

    await waitFor(() => {
      expect(generateRandomBranchName).toHaveBeenCalledWith("/path/to/project");
    });
  });

  it("generates AI branch name when prompt is provided", async () => {
    setAppState("/path/to/project");
    renderDialog(true);

    // Scope to the real dialog element (not Radix's aria-hidden copy)
    const dialog = await screen.findByRole("dialog");
    const textarea = within(dialog).getByPlaceholderText(
      "What do you want to do?",
    );
    fireEvent.change(textarea, { target: { value: "Fix the login bug" } });

    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => {
      expect(vi.mocked(generateBranchName).mock.calls[0]?.slice(0, 2)).toEqual([
        "Fix the login bug",
        "/path/to/project",
      ]);
    });

  });

  it("applies the typed workspace name to the created workspace", async () => {
    // Regression: the "Workspace name (optional)" input used to feed
    // only the optimistic pending row, so the name was silently dropped
    // the moment the real workspace landed and it kept the
    // backend-assigned title.
    setAppState("/path/to/project");
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(
      within(dialog).getByPlaceholderText("Workspace name (optional)"),
      { target: { value: "  Payments rewrite  " } },
    );
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => {
      // Trimmed, and applied to whatever workspace the create path made.
      expect(renameWorkspace).toHaveBeenCalledWith(
        "ws-new",
        "Payments rewrite",
      );
    });
  });

  it("titles the workspace from the prompt when no workspace name is typed", async () => {
    setAppState("/path/to/project");
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    const textarea = within(dialog).getByPlaceholderText(
      "What do you want to do?",
    );
    fireEvent.change(textarea, { target: { value: "Fix the login bug" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => {
      expect(createWorktreeWorkspaceResult).toHaveBeenCalled();
    });
    // The backend titles a worktree workspace with its branch slug; the
    // prompt replaces that with a readable title, leaving the branch as is.
    await waitFor(() => {
      expect(renameWorkspace).toHaveBeenCalledWith(
        expect.any(String),
        "Fix Login Bug",
      );
    });
  });

  it("uses explicit branch name when provided", async () => {
    setAppState("/path/to/project");
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    const branchInput = within(dialog).getByPlaceholderText("branch name");
    fireEvent.change(branchInput, { target: { value: "my-feature" } });

    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => {
      expect(createWorktreeWorkspaceResult).toHaveBeenCalledWith(
        "/path/to/project",
        "my-feature",
        true,
        "single",
        expect.any(String),
        null,
        null,
        null,
        null,
      );
    });

    expect(generateBranchName).not.toHaveBeenCalled();
    expect(generateRandomBranchName).not.toHaveBeenCalled();
  });

  it("keeps a new worktree prompt without claiming the agent opened when its write fails", async () => {
    setAppState("/path/to/project");
    (applyPreset as Mock).mockRejectedValueOnce("Terminal shell is not writable");
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText("What do you want to do?"), {
      target: { value: "Fix the login bug" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      expect.stringContaining("could not be confirmed open"),
      expect.objectContaining({ action: expect.objectContaining({ label: "Copy prompt" }) }),
    ));
    expect((createWorktreeWorkspaceResult as Mock).mock.calls[0][6]).toBeNull();
    expect(applyPreset).toHaveBeenCalledWith(
      "ws-new", "builtin-claude", "current_terminal", null,
      { model: null, reasoning: null, context: null }, true, "tab-default",
    );
    const saved = Object.values(useChatDraftStore.getState().draftsById)[0];
    expect(saved.inputDraft).toBe("Fix the login bug");
    expect(saved.manualPromptRequired).toBe(false);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("describes a confirmed launch command without claiming the agent is ready", async () => {
    setAppState("/path/to/project");
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText("What do you want to do?"), {
      target: { value: "Fix the login bug" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(
      expect.stringContaining("launch command reached a terminal. Paste this task only when the agent's input is visible"),
      expect.objectContaining({ action: expect.objectContaining({ label: "Copy prompt" }) }),
    ));
    expect(applyPreset).toHaveBeenCalledTimes(1);
  });

  it("keeps a partially launched worktree prompt and opens its confirmed tab", async () => {
    setAppState("/path/to/project");
    (applyPreset as Mock).mockRejectedValueOnce(new PartialPresetLaunchError({
      confirmed_tab_ids: ["tab-default"],
      total_commands: 2,
      error: "second terminal rejected the write",
    }));
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText("What do you want to do?"), {
      target: { value: "Fix the login bug" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      expect.stringContaining("opened 1 of 2 tabs"),
      expect.objectContaining({
        action: expect.objectContaining({ label: "Copy prompt" }),
        cancel: expect.objectContaining({ label: "Open terminal" }),
      }),
    ));
    expect(activateTab).toHaveBeenCalledWith("ws-new", "tab-default");
    const saved = Object.values(useChatDraftStore.getState().draftsById)[0];
    expect(saved.inputDraft).toBe("Fix the login bug");
    expect(saved.manualPromptRequired).toBe(true);
    expect(toast.success).not.toHaveBeenCalled();
    expect(applyPreset).toHaveBeenCalledTimes(1);
  });

  it("keeps a partial prompt without an agent link if its confirmed tab closed", async () => {
    setAppState("/path/to/project");
    (getAppState as Mock).mockResolvedValueOnce({
      workspaces: [{ workspace_id: "ws-new", tabs: [] }],
    });
    (applyPreset as Mock).mockRejectedValueOnce(new PartialPresetLaunchError({
      confirmed_tab_ids: ["tab-default"],
      total_commands: 2,
      error: "second terminal rejected the write",
    }));
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText("What do you want to do?"), {
      target: { value: "Fix the login bug" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      expect.stringContaining("1 of 2 preset commands reached terminals; no terminal tab remains open"),
      expect.objectContaining({ action: expect.objectContaining({ label: "Copy prompt" }) }),
    ));
    const options = (toast.warning as Mock).mock.calls[0][1];
    expect(options.cancel).toBeUndefined();
    expect(activateTab).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    const saved = Object.values(useChatDraftStore.getState().draftsById)[0];
    expect(saved.inputDraft).toBe("Fix the login bug");
    expect(saved.manualPromptRequired).toBe(true);
    expect(applyPreset).toHaveBeenCalledTimes(1);
  });

  it("threads a remembered model selection through to the confirmed preset launch", async () => {
    // A cli-kind preset so the model-selection wiring actually engages
    // (the shared mock preset omits `kind` and is filtered out of the
    // cli-preset list, leaving the model picker absent).
    (getPresets as Mock).mockResolvedValueOnce({
      presets: [
        {
          id: "builtin-claude",
          name: "Claude",
          description: null,
          commands: ["claude --dangerously-skip-permissions"],
          working_directory: null,
          launch_mode: "NewTab",
          icon: null,
          pinned: true,
          is_builtin: true,
          auto_run_on_workspace: false,
          auto_run_on_new_tab: false,
          kind: "cli",
        },
      ],
    });
    // A remembered pick for the Claude family — including a reasoning
    // level, which must survive capability refresh and launch resolution.
    useUIStore.setState({
      lastModelSelections: {
        claude: { model: "claude-sonnet-4-6", reasoning: "high", context: null },
      },
    });
    setAppState("/path/to/project");
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText("branch name"), {
      target: { value: "my-feature" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => {
      expect(createWorktreeWorkspaceResult).toHaveBeenCalled();
    });
    // Workspace creation starts only the terminal. The confirmed preset
    // write receives the remembered model pick, even without a prompt.
    const call = (createWorktreeWorkspaceResult as Mock).mock.calls[0];
    expect(call[6]).toBeNull();
    expect(call[8]).toBeNull();
    await waitFor(() => expect(applyPreset).toHaveBeenCalledWith(
      "ws-new", "builtin-claude", "current_terminal", null,
      { model: "claude-sonnet-4-6", reasoning: "high", context: null },
      true, "tab-default",
    ));
    // And the stored preference is not corrupted by the launch.
    expect(useUIStore.getState().lastModelSelections.claude).toEqual({
      model: "claude-sonnet-4-6",
      reasoning: "high",
      context: null,
    });
  });

  it("activates existing workspace when branch already has one", async () => {
    setAppState("/path/to/project", [
      {
        cwd: "/path/to/project/wt",
        git_branch: "fix-login-bug",
        project_root: "/path/to/project",
      },
    ]);
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    const textarea = within(dialog).getByPlaceholderText(
      "What do you want to do?",
    );
    fireEvent.change(textarea, {
      target: { value: "Fix the login bug" },
    });

    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => {
      expect(activateWorkspace).toHaveBeenCalledWith("ws-extra-0");
    });

    expect(createWorktreeWorkspaceResult).not.toHaveBeenCalled();
    // The dedup must not be silent — that's what made re-linking an issue
    // look like "nothing happened" and quietly dropped the typed message.
    expect(toast.success).toHaveBeenCalledWith(
      expect.stringContaining("prompt. It is saved"),
      expect.objectContaining({ action: expect.objectContaining({ label: "Copy prompt" }) }),
    );
    expect(Object.values(useChatDraftStore.getState().draftsById)[0].inputDraft).toBe("Fix the login bug");
  });

  it("surfaces an 'Open it' notice before submit when the branch already has a workspace", async () => {
    setAppState("/path/to/project", [
      {
        cwd: "/path/to/project/wt",
        git_branch: "my-feature",
        project_root: "/path/to/project",
      },
    ]);
    const onOpenChange = vi.fn();
    renderDialog(true, onOpenChange);

    const dialog = await screen.findByRole("dialog");
    const branchInput = within(dialog).getByPlaceholderText("branch name");
    // Mirrors what linking an issue does: auto-fill a branch that already
    // belongs to a workspace.
    fireEvent.change(branchInput, { target: { value: "my-feature" } });

    // Proactive notice + action appear without submitting.
    const openBtn = await within(dialog).findByRole("button", {
      name: /Open it/i,
    });
    expect(
      within(dialog).getByText(/already has a workspace/i),
    ).toBeInTheDocument();

    fireEvent.click(openBtn);

    await waitFor(() => {
      expect(activateWorkspace).toHaveBeenCalledWith("ws-extra-0");
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(createWorktreeWorkspaceResult).not.toHaveBeenCalled();
  });

  it("tells the user their prompt wasn't sent when the backend adopts an existing workspace", async () => {
    // The backend's adopt-existing guard: a live workspace already claims
    // the worktree path, so instead of creating a duplicate it focuses the
    // existing one and DROPS the typed prompt (injecting into an in-flight
    // session would be worse). That must not be silent.
    (createWorktreeWorkspaceResult as Mock).mockResolvedValueOnce({
      workspaceId: "ws-existing",
      cwd: "/path/to/wt",
      adopted: true,
    });
    setAppState("/path/to/project");
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    const textarea = within(dialog).getByPlaceholderText(
      "What do you want to do?",
    );
    fireEvent.change(textarea, { target: { value: "Fix the login bug" } });

    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => {
      expect(activateWorkspace).toHaveBeenCalledWith("ws-existing");
    });
    expect(toast.success).toHaveBeenCalledWith(
      expect.stringContaining("without sending this prompt"),
      expect.objectContaining({ action: expect.objectContaining({ label: "Copy prompt" }) }),
    );
    const saved = Object.values(useChatDraftStore.getState().draftsById)[0];
    expect(saved.inputDraft).toBe("Fix the login bug");
    expect(saved.manualPromptRequired).toBe(false);
  });

  it("does not rename an adopted workspace to the typed name", async () => {
    // An adopted workspace belongs to a session someone is already using.
    // The typed name is meant for the workspace this dialog CREATES — the
    // dialog never creates one here, so retitling the adoptee would rename
    // another workspace out from under its owner.
    (createWorktreeWorkspaceResult as Mock).mockResolvedValueOnce({
      workspaceId: "ws-existing",
      cwd: "/path/to/wt",
      adopted: true,
    });
    setAppState("/path/to/project");
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(
      within(dialog).getByPlaceholderText("Workspace name (optional)"),
      { target: { value: "Payments rewrite" } },
    );
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => {
      expect(activateWorkspace).toHaveBeenCalledWith("ws-existing");
    });
    expect(renameWorkspace).not.toHaveBeenCalled();
  });

  it("does not show the adoption notice for a freshly created workspace", async () => {
    setAppState("/path/to/project");
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(
      within(dialog).getByPlaceholderText("What do you want to do?"),
      { target: { value: "Fix the login bug" } },
    );
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => {
      expect(activateWorkspace).toHaveBeenCalledWith("ws-new");
    });
    expect(toast.info).not.toHaveBeenCalled();
  });
});

describe("Project directory auto-fill", () => {
  it("auto-fills project root from + button context", async () => {
    useAppStore.setState({
      appState: {
        schema_version: 1,
        active_workspace_id: "ws-wt",
        workspaces: [
          makeWs({
            workspace_id: "ws-wt",
            cwd: "/home/user/.codemux/worktrees/myapp/feature-1",
            git_branch: "feature-1",
            project_root: "/home/user/myapp",
            worktree_path:
              "/home/user/.codemux/worktrees/myapp/feature-1",
          }),
        ],
        terminal_sessions: [],
        browser_sessions: [],
        agent_browser_sessions: [],
        notifications: [],
        detected_ports: [],
      pane_statuses: {},
        persistence: {
          schema_version: 1,
          stores_layout_metadata: true,
          stores_terminal_metadata: true,
          stores_live_process_state: false,
        },
        config: {} as AppStateSnapshot["config"],
      },
    });

    useUIStore.setState({ newWorkspaceProjectDir: "/home/user/myapp" });

    renderDialog(true);

    await waitFor(() => {
      expect(checkIsGitRepo).toHaveBeenCalledWith("/home/user/myapp");
    });
  });

  it("falls back to project_root when no + button context", async () => {
    useAppStore.setState({
      appState: {
        schema_version: 1,
        active_workspace_id: "ws-wt",
        workspaces: [
          makeWs({
            workspace_id: "ws-wt",
            cwd: "/home/user/.codemux/worktrees/myapp/feature-1",
            git_branch: "feature-1",
            project_root: "/home/user/myapp",
            worktree_path:
              "/home/user/.codemux/worktrees/myapp/feature-1",
          }),
        ],
        terminal_sessions: [],
        browser_sessions: [],
        agent_browser_sessions: [],
        notifications: [],
        detected_ports: [],
      pane_statuses: {},
        persistence: {
          schema_version: 1,
          stores_layout_metadata: true,
          stores_terminal_metadata: true,
          stores_live_process_state: false,
        },
        config: {} as AppStateSnapshot["config"],
      },
    });

    useUIStore.setState({ newWorkspaceProjectDir: null });

    renderDialog(true);

    await waitFor(() => {
      expect(checkIsGitRepo).toHaveBeenCalledWith("/home/user/myapp");
    });
  });
});

// ── Prompt injection tests ──

import { buildPromptWithIssueContext } from "./new-workspace-dialog";

describe("buildPromptWithIssueContext", () => {
  const issue = { number: 92, title: "Backend endpoints", state: "Open" as const, labels: ["enhancement", "backend"] };

  it("prepends issue context when issue is provided", () => {
    const result = buildPromptWithIssueContext("fix the bug", issue, "Full issue description here.");
    expect(result).toContain("Issue #92: Backend endpoints");
    expect(result).toContain("Status: Open");
    expect(result).toContain("Labels: enhancement, backend");
    expect(result).toContain("Full issue description here.");
    expect(result).toContain("fix the bug");
    // Context comes before user prompt
    expect(result.indexOf("Issue #92")).toBeLessThan(result.indexOf("fix the bug"));
  });

  it("returns raw prompt when no issue", () => {
    const result = buildPromptWithIssueContext("fix the bug", null, null);
    expect(result).toBe("fix the bug");
  });

  it("includes title/number/labels but omits body when body is null", () => {
    const result = buildPromptWithIssueContext("fix it", issue, null);
    expect(result).toContain("Issue #92: Backend endpoints");
    expect(result).toContain("Labels: enhancement, backend");
    expect(result).not.toContain("Description:");
    expect(result).toContain("fix it");
  });

  it("truncates body at 10000 chars with [truncated] marker", () => {
    const longBody = "x".repeat(15000);
    const result = buildPromptWithIssueContext("task", issue, longBody);
    expect(result).toContain("...[truncated]");
    // The body portion should be at most 10000 chars + marker
    expect(result).not.toContain("x".repeat(10001));
  });

  it("omits labels line when labels array is empty", () => {
    const noLabels = { ...issue, labels: [] as string[] };
    const result = buildPromptWithIssueContext("task", noLabels, "body");
    expect(result).not.toContain("Labels:");
  });
});

// ── Fetch before branch listing tests ──

describe("Fetch before branch listing", () => {
  it("lists local branches without waiting for the network fetch", async () => {
    setAppState("/path/to/project");
    (listBranches as Mock).mockResolvedValue(["main"]);
    // A fetch that never finishes (slow VPN, offline with a long timeout).
    (gitFetchPrune as Mock).mockReturnValue(new Promise(() => {}));

    renderDialog(true);

    await waitFor(() => {
      expect(gitFetchPrune).toHaveBeenCalledWith("/path/to/project");
      expect(listBranches).toHaveBeenCalledWith("/path/to/project", false);
      expect(listBranches).toHaveBeenCalledWith("/path/to/project", true);
    });
    expect(listBranches).toHaveBeenCalledTimes(2);
  });

  it("re-lists branches once the fetch lands", async () => {
    setAppState("/path/to/project");
    let finishFetch!: () => void;
    (gitFetchPrune as Mock).mockReturnValue(
      new Promise<void>((resolve) => {
        finishFetch = resolve;
      }),
    );

    renderDialog(true);

    await waitFor(() => expect(listBranches).toHaveBeenCalledTimes(2));
    finishFetch();
    await waitFor(() => expect(listBranches).toHaveBeenCalledTimes(4));
  });

  it("still lists branches when fetch fails (no network)", async () => {
    setAppState("/path/to/project");
    (gitFetchPrune as Mock).mockRejectedValue(new Error("network error"));
    (listBranches as Mock).mockResolvedValue(["main", "dev"]);

    renderDialog(true);

    // Even though fetch failed, branches should load from local refs
    await waitFor(() => {
      expect(listBranches).toHaveBeenCalledWith("/path/to/project", false);
      expect(listBranches).toHaveBeenCalledWith("/path/to/project", true);
    });
  });

  it("still lists branches when fetch times out", async () => {
    setAppState("/path/to/project");
    (gitFetchPrune as Mock).mockRejectedValue(
      new Error("git fetch timed out after 10 seconds"),
    );
    (listBranches as Mock).mockResolvedValue(["main"]);

    renderDialog(true);

    await waitFor(() => {
      expect(listBranches).toHaveBeenCalledWith("/path/to/project", false);
    });
  });
});

describe("Default base branch", () => {
  it("defaults to main even when repo checkout is on a PR branch", async () => {
    setAppState("/path/to/project");
    (getGitBranchInfo as Mock).mockResolvedValue({
      branch: "feature-pr-branch",
      ahead: 2,
      behind: 0,
    });

    renderDialog(true);

    // Wait for branch data to load
    await waitFor(() => {
      expect(getGitBranchInfo).toHaveBeenCalledWith("/path/to/project");
    });

    // The branch picker button should show "main", not the repo's current branch
    const dialog = await screen.findByRole("dialog");
    const branchPicker = within(dialog).getByText("main");
    expect(branchPicker).toBeInTheDocument();
    expect(within(dialog).queryByText("feature-pr-branch")).not.toBeInTheDocument();
  });

  // Regression: the user reported that opening the dialog on a repo whose
  // default branch is `master` (not `main`) still showed `main` in the pill
  // and then errored out on create. The fix is to seed `baseBranch` from
  // `useDefaultBranch(projectDir)` instead of hardcoding "main". This test
  // verifies the pill adopts whatever the backend detection returns.
  it("seeds the base-branch pill from getDefaultBranch (master, not hardcoded main)", async () => {
    setAppState("/path/to/project");
    (getDefaultBranch as Mock).mockResolvedValue("master");

    renderDialog(true);

    // Wait for the async useDefaultBranch fetch to resolve and the effect
    // to swap "main" → "master" on the pill.
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(within(dialog).getByText("master")).toBeInTheDocument();
    });
    // And the placeholder "main" should be gone — otherwise the effect
    // didn't actually run and the pill is just showing both somehow.
    expect(within(dialog).queryByText("main")).not.toBeInTheDocument();
  });

  // Regression: same fix for any default branch name. Repos can have
  // arbitrary defaults (e.g. `develop`, `trunk`). The hook returns
  // whatever `git symbolic-ref refs/remotes/origin/HEAD` resolves to;
  // the dialog must adopt it verbatim.
  it("seeds the base-branch pill from getDefaultBranch (arbitrary name)", async () => {
    setAppState("/path/to/project");
    (getDefaultBranch as Mock).mockResolvedValue("develop");

    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(within(dialog).getByText("develop")).toBeInTheDocument();
    });
  });

  // Regression: the detected default must not override an explicit user
  // pick. If the user clicks the pill and picks `feature-x`, then the
  // useDefaultBranch fetch resolves later, the picker should NOT clobber
  // their pick back to the detected default.
  it("does not override the pill once the user has manually picked a branch", async () => {
    setAppState("/path/to/project");
    // Make getDefaultBranch resolve slowly so we can pick first
    let resolveDefault!: (v: string) => void;
    (getDefaultBranch as Mock).mockReturnValue(
      new Promise<string>((resolve) => {
        resolveDefault = resolve;
      }),
    );
    (listBranches as Mock).mockResolvedValue(["main", "master", "feature-x"]);
    // Also seed the detailed list so the BranchPicker popover has options
    const { listBranchesDetailed } = await import("@/tauri/commands");
    (listBranchesDetailed as Mock).mockResolvedValue([
      { name: "main", last_commit_unix: 1, is_local: true, is_remote: true, is_head: true },
      { name: "master", last_commit_unix: 2, is_local: true, is_remote: true, is_head: false },
      {
        name: "feature-x",
        last_commit_unix: 3,
        is_local: true,
        is_remote: false,
        is_head: false,
      },
    ]);

    renderDialog(true);

    const dialog = await screen.findByRole("dialog");

    // The dialog focuses the prompt on a 100ms timer, and that focus move
    // dismisses an open popover. Wait for it so it can't close the picker
    // between opening it and clicking a row on a slow runner.
    await waitFor(() => {
      expect(
        within(dialog).getByPlaceholderText("What do you want to do?"),
      ).toHaveFocus();
    });

    // Open the pill and pick `feature-x`
    const pillButton = within(dialog).getByText("main").closest("button")!;
    fireEvent.click(pillButton);
    const featureRow = await screen.findByText("feature-x");
    fireEvent.click(featureRow);

    // Confirm the pill switched to feature-x
    await waitFor(() => {
      expect(within(dialog).getByText("feature-x")).toBeInTheDocument();
    });

    // NOW let the detected default resolve. It must NOT clobber the user's pick.
    resolveDefault("master");
    // Give React a tick to settle any pending effects.
    await new Promise((r) => setTimeout(r, 50));

    expect(within(dialog).getByText("feature-x")).toBeInTheDocument();
    expect(within(dialog).queryByText("master")).not.toBeInTheDocument();
  });
});

// ── Clipboard image paste ─────────────────────────────────────────
//
// The dialog delegates the entire paste flow to a single Rust
// command (`paste_clipboard_image_to_file`) so the image bytes
// never cross the JS IPC boundary. These tests verify the wiring:
// the command returns a path, the path lands as an attachment chip,
// and a clipboard miss (no image) is silent so plain-text paste
// still works through the default browser path.

describe("Clipboard image paste", () => {
  function firePaste(textarea: Element) {
    // The handler ignores clipboardData entirely — the Rust command
    // does the read. We still need to dispatch a real `paste` event
    // so React's synthetic event fires; the payload doesn't matter.
    fireEvent.paste(textarea, {
      clipboardData: {
        items: [],
        files: [],
        types: [],
        getData: () => "",
      },
    });
  }

  it("calls pasteClipboardImageToFile when paste fires", async () => {
    setAppState("/path/to/project");
    (pasteClipboardImageToFile as Mock).mockResolvedValue(
      "/tmp/codemux-clipboard-images/paste-abc.png",
    );

    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    const textarea = within(dialog).getByPlaceholderText(
      "What do you want to do?",
    );
    firePaste(textarea);

    await waitFor(() => {
      expect(pasteClipboardImageToFile).toHaveBeenCalledTimes(1);
    });
  });

  it("adds the returned path as an attachment chip", async () => {
    setAppState("/path/to/project");
    (pasteClipboardImageToFile as Mock).mockResolvedValue(
      "/tmp/codemux-clipboard-images/paste-xyz.png",
    );

    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    const textarea = within(dialog).getByPlaceholderText(
      "What do you want to do?",
    );
    firePaste(textarea);

    // Pasted clipboard images carry a `paste-<uuid>` temp filename
    // that's noise to the user, so the chip shows a friendly "Pasted
    // image" label and keeps the real path in the hover title (which is
    // what the submit flow consumes).
    //
    // The default 1000ms waitFor isn't enough on a busy Windows CI
    // runner: paste → await mock → setAttachments → React commit can
    // stretch past a second when the runner is under load. The fail
    // mode was Windows-only (Linux/macOS resolved well under 100ms),
    // so we widen the budget rather than pushing on a real bug.
    await waitFor(
      () => {
        const chips = within(dialog).getAllByText("Pasted image");
        expect(chips.length).toBeGreaterThan(0);
      },
      { timeout: 5000 },
    );
    const chip = within(dialog)
      .getByText("Pasted image")
      .closest("[title]");
    expect(chip?.getAttribute("title")).toContain("paste-xyz.png");
  });

  it("stays silent when the OS clipboard has no image", async () => {
    // The Rust command rejects when the clipboard does not hold an
    // image. The handler must treat that as "let default paste
    // behaviour run" — no chip, no error toast, no crash.
    setAppState("/path/to/project");
    (pasteClipboardImageToFile as Mock).mockRejectedValue(
      new Error("clipboard read_image failed"),
    );

    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    const textarea = within(dialog).getByPlaceholderText(
      "What do you want to do?",
    );
    firePaste(textarea);

    await waitFor(() => {
      expect(pasteClipboardImageToFile).toHaveBeenCalled();
    });

    // No chip should appear. Probe by the friendly pasted-image label
    // so the test isn't sensitive to other chip text.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(within(dialog).queryByText("Pasted image")).toBeNull();
  });

  it("does not double-add the same path on repeated paste", async () => {
    // Defensive: if the same image ends up at the same path (e.g.
    // a deterministic temp filename collision), the chip strip must
    // de-dupe so the user doesn't see two identical chips for one
    // pasted image.
    setAppState("/path/to/project");
    (pasteClipboardImageToFile as Mock).mockResolvedValue(
      "/tmp/codemux-clipboard-images/paste-dupe.png",
    );

    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    const textarea = within(dialog).getByPlaceholderText(
      "What do you want to do?",
    );
    firePaste(textarea);
    // Same Windows-CI-runner slowness the sibling chip test above
    // documents: the paste → await mock → setAttachments → React
    // commit chain can exceed the default 1000ms budget under load,
    // so the first chip isn't mounted yet when waitFor gives up.
    // Kept just under vitest's 5000ms per-test timeout so a real
    // failure still surfaces waitFor's DOM dump instead of a bare
    // "test timed out" with no diagnostic.
    await waitFor(
      () => {
        expect(within(dialog).getAllByText("Pasted image").length).toBe(1);
      },
      { timeout: 4000 },
    );

    firePaste(textarea);
    await waitFor(() => {
      expect(pasteClipboardImageToFile).toHaveBeenCalledTimes(2);
    });
    // Still exactly one chip.
    expect(within(dialog).getAllByText("Pasted image").length).toBe(1);
  });
});

// ── Failure recovery, validation, non-git and default-branch routing ──

/** The dialog wired to the store the way the sidebar mounts it, so a
 *  "Reopen" from a failed create can open it again. */
function StoreDrivenDialog() {
  const open = useUIStore((s) => s.showNewWorkspaceDialog);
  const setOpen = useUIStore((s) => s.setShowNewWorkspaceDialog);
  return (
    <TooltipProvider>
      <NewWorkspaceDialog open={open} onOpenChange={(next) => setOpen(next)} />
    </TooltipProvider>
  );
}

describe("branchNameError", () => {
  it("accepts empty and ordinary names", () => {
    expect(branchNameError("")).toBeNull();
    expect(branchNameError("feature/1234-fix-checkout-race")).toBeNull();
  });

  it.each([
    ["my branch", "spaces"],
    ["fix..it", ".."],
    ["what?", "~ ^ : ? * ["],
    ["-leading", "start with -"],
    ["trailing/", "/"],
    ["refs.lock", ".lock"],
    ["feature/.hidden", "start with ."],
    ["ends.", "end with ."],
    ["a@{1}", "@{"],
    ["HEAD", "reserved"],
  ])("rejects %s", (name, reason) => {
    expect(branchNameError(name)).toContain(reason);
  });
});

describe("Failure recovery", () => {
  it("keeps the draft on a failed create and Reopen restores it", async () => {
    setAppState("/path/to/project");
    (createWorktreeWorkspaceResult as Mock).mockRejectedValueOnce(
      "fatal: '/wt/my-feature' already exists",
    );
    useUIStore.setState({ showNewWorkspaceDialog: true });
    render(<StoreDrivenDialog />);

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(
      within(dialog).getByPlaceholderText("What do you want to do?"),
      { target: { value: "A long task prompt" } },
    );
    fireEvent.change(within(dialog).getByPlaceholderText("branch name"), {
      target: { value: "my-feature" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => {
      expect(useUIStore.getState().pendingWorkspaces[0]?.status).toBe("failed");
    });
    const failed = useUIStore.getState().pendingWorkspaces[0];
    expect(failed.errorMessage).toBe("fatal: '/wt/my-feature' already exists");
    expect(failed.draft?.prompt).toBe("A long task prompt");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    const [message, opts] = (toast.error as Mock).mock.calls[0];
    expect(message).toBe(
      "Couldn't create workspace: fatal: '/wt/my-feature' already exists",
    );
    expect(opts.action.label).toBe("Reopen");

    act(() => opts.action.onClick());

    const reopened = await screen.findByRole("dialog");
    expect(
      within(reopened).getByPlaceholderText("What do you want to do?"),
    ).toHaveValue("A long task prompt");
    expect(within(reopened).getByPlaceholderText("branch name")).toHaveValue(
      "my-feature",
    );
    // The failed row stays while the reopened dialog is up.
    expect(useUIStore.getState().pendingWorkspaces).toHaveLength(1);
  });

  it("keeps the failed row when the reopened dialog closes without a retry", async () => {
    setAppState("/path/to/project");
    (createWorktreeWorkspaceResult as Mock)
      .mockRejectedValueOnce("fatal: boom")
      .mockRejectedValueOnce("fatal: boom again");
    useUIStore.setState({ showNewWorkspaceDialog: true });
    render(<StoreDrivenDialog />);

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(
      within(dialog).getByPlaceholderText("What do you want to do?"),
      { target: { value: "Do not lose me" } },
    );
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));
    await waitFor(() => {
      expect(useUIStore.getState().pendingWorkspaces[0]?.status).toBe("failed");
    });
    const failedId = useUIStore.getState().pendingWorkspaces[0].id;
    const [, opts] = (toast.error as Mock).mock.calls[0];

    // Reopen, then close without resubmitting.
    act(() => opts.action.onClick());
    await screen.findByRole("dialog");
    act(() => useUIStore.getState().setShowNewWorkspaceDialog(false));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(useUIStore.getState().pendingWorkspaces.map((p) => p.id)).toEqual([
      failedId,
    ]);

    // The toast's Reopen still works, and a retry replaces the old row.
    act(() => opts.action.onClick());
    const reopened = await screen.findByRole("dialog");
    expect(
      within(reopened).getByPlaceholderText("What do you want to do?"),
    ).toHaveValue("Do not lose me");
    fireEvent.click(within(reopened).getByRole("button", { name: /Create/i }));
    await waitFor(() => {
      expect(useUIStore.getState().pendingWorkspaces[0]?.errorMessage).toBe(
        "fatal: boom again",
      );
    });
    expect(useUIStore.getState().pendingWorkspaces).toHaveLength(1);
    expect(useUIStore.getState().pendingWorkspaces[0].id).not.toBe(failedId);
  });

  it("restores attachments and the linked issue on Reopen and resubmits them", async () => {
    setAppState("/path/to/project");
    render(<StoreDrivenDialog />);
    act(() => {
      useUIStore.getState().addPendingWorkspace({
        id: "pending-i",
        name: "fix-it",
        projectPath: "/path/to/project",
        status: "failed",
        errorMessage: "boom",
        draft: {
          projectDir: "/path/to/project",
          workspaceName: "",
          branchName: "fix-it",
          branchAutoFilled: false,
          prompt: "Look at this",
          attachments: ["/tmp/shot.png"],
          linkedIssue: {
            number: 92,
            title: "Backend endpoints",
            state: "Open",
            labels: [],
            assignees: [],
            url: "https://github.com/u/r/issues/92",
            body: null,
            comments: [],
            totalComments: 0,
            updatedAt: null,
          },
          selectedAgentId: "builtin-claude",
          modelSelection: { model: null, reasoning: null, context: null },
          baseBranch: "main",
          branchMode: "create_new",
          openExistingBranch: null,
        },
      });
      useUIStore.getState().reopenPendingWorkspace("pending-i");
    });

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("shot.png")).toBeInTheDocument();
    expect(within(dialog).getByText("Backend endpoints")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));
    await waitFor(() => expect(createWorktreeWorkspaceResult).toHaveBeenCalled());
    expect((createWorktreeWorkspaceResult as Mock).mock.calls[0][5]).toBeNull();
    await waitFor(() => expect(Object.values(useChatDraftStore.getState().draftsById)).toHaveLength(1));
    const savedPrompt = Object.values(useChatDraftStore.getState().draftsById)[0].inputDraft;
    expect(savedPrompt).toContain("Look at this");
    expect(savedPrompt).toContain("Attached files:\n- /tmp/shot.png");
    expect(savedPrompt).toContain("#92");
    expect(savedPrompt).toContain("Implement the backend endpoints.");
    // The retry replaced the failed row.
    await waitFor(() =>
      expect(
        useUIStore.getState().pendingWorkspaces.some((p) => p.id === "pending-i"),
      ).toBe(false),
    );
  });

  // Regression: reopening a draft for a different project than the dialog
  // last held used to read as a mid-dialog project switch, which re-armed
  // default-branch adoption and replaced the draft's base with "main".
  it("keeps the draft's base branch when Reopen switches project", async () => {
    setAppState("/proj-b");
    useUIStore.setState({ showNewWorkspaceDialog: true });
    render(<StoreDrivenDialog />);
    await screen.findByRole("dialog");
    await waitFor(() => expect(getDefaultBranch).toHaveBeenCalledWith("/proj-b"));
    act(() => useUIStore.getState().setShowNewWorkspaceDialog(false));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );

    act(() => {
      useUIStore.getState().addPendingWorkspace({
        id: "pending-a",
        name: "fix-a",
        projectPath: "/proj-a",
        status: "failed",
        errorMessage: "boom",
        draft: {
          projectDir: "/proj-a",
          workspaceName: "",
          branchName: "fix-a",
          branchAutoFilled: false,
          prompt: "Retry me",
          attachments: [],
          linkedIssue: null,
          selectedAgentId: "builtin-claude",
          modelSelection: { model: null, reasoning: null, context: null },
          baseBranch: "develop",
          branchMode: "create_new",
          openExistingBranch: null,
        },
      });
      useUIStore.getState().reopenPendingWorkspace("pending-a");
    });

    const reopened = await screen.findByRole("dialog");
    await waitFor(() => expect(getDefaultBranch).toHaveBeenCalledWith("/proj-a"));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(within(reopened).getByText("develop")).toBeInTheDocument();
    expect(within(reopened).queryByText("main")).not.toBeInTheDocument();
  });

  it("keeps the draft's model pick over the remembered one on Reopen", async () => {
    (getPresets as Mock).mockResolvedValueOnce({
      presets: [
        {
          id: "builtin-claude",
          name: "Claude",
          description: null,
          commands: ["claude --dangerously-skip-permissions"],
          working_directory: null,
          launch_mode: "NewTab",
          icon: null,
          pinned: true,
          is_builtin: true,
          auto_run_on_workspace: false,
          auto_run_on_new_tab: false,
          kind: "cli",
        },
      ],
    });
    useUIStore.setState({
      lastModelSelections: {
        claude: { model: "claude-sonnet-4-6", reasoning: "high", context: null },
      },
    });
    setAppState("/path/to/project");
    render(<StoreDrivenDialog />);
    act(() => {
      useUIStore.getState().addPendingWorkspace({
        id: "pending-m",
        name: "my-feature",
        projectPath: "/path/to/project",
        status: "failed",
        draft: {
          projectDir: "/path/to/project",
          workspaceName: "",
          branchName: "my-feature",
          branchAutoFilled: false,
          prompt: "",
          attachments: [],
          linkedIssue: null,
          selectedAgentId: "builtin-claude",
          modelSelection: {
            model: "claude-sonnet-4-6",
            reasoning: null,
            context: null,
          },
          baseBranch: "main",
          branchMode: "create_new",
          openExistingBranch: null,
        },
      });
      useUIStore.getState().reopenPendingWorkspace("pending-m");
    });

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(getPresets).toHaveBeenCalled());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => expect(createWorktreeWorkspaceResult).toHaveBeenCalled());
    expect((createWorktreeWorkspaceResult as Mock).mock.calls[0][8]).toBeNull();
    await waitFor(() => expect(applyPreset).toHaveBeenCalledWith(
      "ws-new", "builtin-claude", "current_terminal", null,
      { model: "claude-sonnet-4-6", reasoning: null, context: null },
      true, "tab-default",
    ));
  });

  it("blocks submit on an invalid branch name and says why", async () => {
    setAppState("/path/to/project");
    const onOpenChange = vi.fn();
    renderDialog(true, onOpenChange);

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText("branch name"), {
      target: { value: "my feature" },
    });

    expect(
      within(dialog).getByText("Branch names can't contain spaces"),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /Create/i })).toBeDisabled();

    fireEvent.keyDown(dialog, { key: "Enter", ctrlKey: true });
    await act(async () => {});

    expect(onOpenChange).not.toHaveBeenCalled();
    expect(createWorktreeWorkspaceResult).not.toHaveBeenCalled();
  });
});

describe("Branch picker shortcuts", () => {
  const detailed = [
    { name: "main", last_commit_unix: 1, is_local: true, is_remote: true, is_head: true },
    { name: "feat-wt", last_commit_unix: 2, is_local: true, is_remote: false, is_head: false },
  ];

  async function openPicker() {
    const dialog = await screen.findByRole("dialog");
    // The prompt grabs focus on a 100ms timer and would dismiss the popover.
    await waitFor(() => {
      expect(
        within(dialog).getByPlaceholderText("What do you want to do?"),
      ).toHaveFocus();
    });
    fireEvent.click(within(dialog).getByText("main").closest("button")!);
    return dialog;
  }

  it("shows Syncing while git fetch runs and drops it when done", async () => {
    setAppState("/path/to/project");
    let finishFetch!: () => void;
    (gitFetchPrune as Mock).mockReturnValue(
      new Promise<void>((resolve) => {
        finishFetch = resolve;
      }),
    );
    (listBranchesDetailed as Mock).mockResolvedValue(detailed);
    renderDialog(true);

    await openPicker();
    // Local refs are listed while the fetch is still running.
    expect(await screen.findByText("feat-wt")).toBeInTheDocument();
    expect(screen.getByText("Syncing")).toBeInTheDocument();

    await act(async () => finishFetch());
    await waitFor(() => expect(screen.queryByText("Syncing")).toBeNull());
  });

  it("reveals the row actions on the keyboard-selected row", async () => {
    setAppState("/path/to/project");
    (listBranchesDetailed as Mock).mockResolvedValue(detailed);
    renderDialog(true);

    await openPicker();
    const row = (await screen.findByText("feat-wt")).closest("[cmdk-item]")!;
    const actions = within(row as HTMLElement)
      .getByRole("button", { name: /Open/ })
      .closest("span")!;
    expect(actions.className).toContain("group-data-[selected=true]/row:flex");
  });

  it("keeps a failed worktree import recoverable instead of failing silently", async () => {
    setAppState("/path/to/project");
    (listBranchesDetailed as Mock).mockResolvedValue(detailed);
    (listWorktrees as Mock).mockResolvedValue([
      { path: "/wt/feat-wt", branch: "feat-wt", is_bare: false },
    ]);
    (importWorktreeWorkspace as Mock).mockRejectedValueOnce("worktree is locked");
    useUIStore.setState({ showNewWorkspaceDialog: true });
    render(<StoreDrivenDialog />);

    const dialog = await openPicker();
    fireEvent.change(
      within(dialog).getByPlaceholderText("What do you want to do?"),
      { target: { value: "Keep me" } },
    );
    fireEvent.click(await screen.findByText("feat-wt"));

    await waitFor(() => {
      expect(useUIStore.getState().pendingWorkspaces[0]?.status).toBe("failed");
    });
    expect(importWorktreeWorkspace).toHaveBeenCalledWith(
      "/wt/feat-wt",
      "feat-wt",
      "single",
    );
    expect(useUIStore.getState().pendingWorkspaces[0].draft?.prompt).toBe(
      "Keep me",
    );
    const [message, opts] = (toast.error as Mock).mock.calls[0];
    expect(message).toBe("Couldn't create workspace: worktree is locked");
    expect(opts.action.label).toBe("Reopen");
  });
});

describe("Non-git project", () => {
  it("explains the missing branch picker and creates in the folder itself", async () => {
    setAppState("/path/to/project");
    (checkIsGitRepo as Mock).mockResolvedValue(false);
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Not a git repo · runs in the folder");
    expect(within(dialog).queryByPlaceholderText("branch name")).toBeNull();

    fireEvent.change(
      within(dialog).getByPlaceholderText("What do you want to do?"),
      { target: { value: "Tidy the notes" } },
    );
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => {
      expect(applyPreset).toHaveBeenCalledWith(
        "ws-new",
        "builtin-claude",
        "current_terminal",
        null,
        { model: null, reasoning: null, context: null },
        true,
        "tab-created",
      );
    });
    expect(Object.values(useChatDraftStore.getState().draftsById)[0].inputDraft).toBe("Tidy the notes");
    expect(createEmptyWorkspace).toHaveBeenCalledWith("/path/to/project");
    expect(createTab).toHaveBeenCalledWith("ws-new", "terminal");
    expect(createWorktreeWorkspaceResult).not.toHaveBeenCalled();
    expect(generateBranchName).not.toHaveBeenCalled();
  });

  it("keeps the prompt recoverable and gives no launch success when the fresh PTY write fails", async () => {
    setAppState("/path/to/project");
    (checkIsGitRepo as Mock).mockResolvedValue(false);
    (applyPreset as Mock).mockRejectedValueOnce("Terminal shell is not writable");
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    fireEvent.change(
      within(dialog).getByPlaceholderText("What do you want to do?"),
      { target: { value: "Tidy the notes" } },
    );
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      expect.stringContaining("could not be confirmed open"),
      expect.objectContaining({ action: expect.objectContaining({ label: "Copy prompt" }) }),
    ));
    expect(toast.success).not.toHaveBeenCalled();
    const saved = Object.values(useChatDraftStore.getState().draftsById)[0];
    expect(saved.inputDraft).toBe("Tidy the notes");
    expect(saved.manualPromptRequired).toBe(false);
  });
});

describe("Detected default branch routing", () => {
  async function submitBranch(branch: string) {
    setAppState("/path/to/project");
    (getDefaultBranch as Mock).mockResolvedValue("trunk");
    (getGitBranchInfo as Mock).mockResolvedValue({
      branch: "feature-x",
      ahead: 0,
      behind: 0,
    });
    (listBranches as Mock).mockResolvedValue(["trunk", "master", "feature-x"]);
    renderDialog(true);

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(listBranches).toHaveBeenCalledTimes(4));
    await within(dialog).findByText("trunk");
    fireEvent.change(within(dialog).getByPlaceholderText("branch name"), {
      target: { value: branch },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /Create/i }));
  }

  it("attaches the repo's detected default to the repo root", async () => {
    await submitBranch("trunk");
    await waitFor(() => {
      expect(createEmptyWorkspace).toHaveBeenCalledWith("/path/to/project");
      expect(createTab).toHaveBeenCalledWith("ws-new", "terminal");
    });
    expect(createWorktreeWorkspaceResult).not.toHaveBeenCalled();
  });

  it("cuts a worktree for master when it is not the default", async () => {
    await submitBranch("master");
    await waitFor(() => {
      expect(createWorktreeWorkspaceResult).toHaveBeenCalledWith(
        "/path/to/project",
        "master",
        false,
        "single",
        null,
        null,
        null,
        null,
        null,
      );
    });
    expect(createWorkspace).not.toHaveBeenCalled();
  });
});
