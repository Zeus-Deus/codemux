/// <reference types="@testing-library/jest-dom/vitest" />
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mockMobileLayout } from "@/components/mobile/test-layout";
import { useMobileNavigationStore } from "@/stores/mobile-navigation-store";
import { renderHook, act } from "@testing-library/react";
import type { AppStateSnapshot, WorkspaceSnapshot } from "@/tauri/types";

// ── Mock Tauri commands ──
vi.mock("@/tauri/commands", () => ({
  pickFolderDialog: vi.fn(),
  checkIsGitRepo: vi.fn().mockResolvedValue(true),
  dbAddRecentProject: vi.fn().mockResolvedValue(undefined),
  gitCloneRepo: vi.fn(),
  createEmptyRepo: vi.fn(),
  createEmptyWorkspace: vi.fn().mockResolvedValue("ws-new"),
  activateWorkspace: vi.fn().mockResolvedValue(undefined),
}));

import {
  pickFolderDialog,
  checkIsGitRepo,
  gitCloneRepo,
  createEmptyWorkspace,
  activateWorkspace,
} from "@/tauri/commands";
import {
  cloneProjectFlow,
  createProjectFlow,
  openProjectAtPath,
  pointHomeDraftAt,
  useProjectActions,
} from "./use-project-actions";
import { createEmptyRepo } from "@/tauri/commands";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useDraftComposerFocusStore } from "@/stores/draft-composer-focus-store";
import { dbAddRecentProject } from "@/tauri/commands";
import { useAppStore } from "@/stores/app-store";
import { useFeatureFlags } from "@/stores/feature-flags";
import { useUIStore } from "@/stores/ui-store";

const mockPickFolderDialog = vi.mocked(pickFolderDialog);
const mockCheckIsGitRepo = vi.mocked(checkIsGitRepo);
const mockGitCloneRepo = vi.mocked(gitCloneRepo);
const mockCreateEmptyWorkspace = vi.mocked(createEmptyWorkspace);
const mockActivateWorkspace = vi.mocked(activateWorkspace);

function makeWs(id: string): WorkspaceSnapshot {
  return {
    workspace_id: id,
    title: `Workspace ${id}`,
    workspace_type: "standard",
    cwd: "/some/path",
    git_branch: null,
    git_ahead: 0,
    git_behind: 0,
    git_additions: 0,
    git_deletions: 0,
    git_changed_files: 0,
    worktree_path: null,
    project_root: null,
    pr_number: null,
    pr_state: null,
    pr_url: null,
    linked_issue: null,
    notification_count: 0,
    notifications_muted: false,
    latest_agent_state: null,
    tabs: [],
    active_tab_id: "",
    active_surface_id: "",
    surfaces: [],
  };
}

function makeAppState(workspaces: WorkspaceSnapshot[]): AppStateSnapshot {
  // The gate only reads `workspaces.length`. Stub the rest with empty
  // defaults so the shape satisfies AppStateSnapshot without pulling in
  // fixtures for fields the gate doesn't care about.
  return {
    schema_version: 1,
    active_workspace_id: workspaces[0]?.workspace_id ?? "",
    workspaces,
    terminal_sessions: [],
    browser_sessions: [],
    agent_browser_sessions: [],
    notifications: [],
    detected_ports: [],
    pane_statuses: {},
    persistence: {} as AppStateSnapshot["persistence"],
    config: {} as AppStateSnapshot["config"],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockCheckIsGitRepo.mockResolvedValue(true);
  mockCreateEmptyWorkspace.mockResolvedValue("ws-new");
  mockActivateWorkspace.mockResolvedValue(undefined);

  // Reset both stores to a pristine state.
  useAppStore.setState({ appState: null });
  useUIStore.setState({
    onboardingProjectDir: null,
    hasSeenOnboarding: false,
  });
  // The legacy first-project onboarding wizard only fires when the
  // Agent Chat GUI is off (see `shouldUseLegacyOnboarding`). The flags
  // store now boots ON to match the backend default, so pin the CLI
  // opt-out state these cases are about.
  useFeatureFlags.setState({
    enableAgentChat: false,
    enableLazyWorkspaceCreation: false,
  });
  window.localStorage.clear();
});

describe("useProjectActions — onboarding trigger gate", () => {
  const actions = {
    openProject: async (actions: ReturnType<typeof useProjectActions>) => {
      mockPickFolderDialog.mockResolvedValue("/home/user/fresh-project");
      await actions.openProject();
      return "/home/user/fresh-project";
    },
    cloneProject: async (actions: ReturnType<typeof useProjectActions>) => {
      mockGitCloneRepo.mockResolvedValue("/home/user/cloned");
      await actions.cloneProject("git@host:u/r.git", "/home/user");
      return "/home/user/cloned";
    },
  };

  // The wizard fires only for truly first-time users: no workspaces, never
  // dismissed (`hasSeenOnboarding` — the re-trap fix), and not on the Agent
  // Chat path (both flags on), where useEnsureDraftWhenEmpty spawns a chat
  // pane instead.
  const cases = [
    { name: "workspaces empty AND not seen", workspaces: 0, seen: false, agentChat: false, lazy: false, fires: true },
    { name: "hasSeenOnboarding is true", workspaces: 0, seen: true, agentChat: false, lazy: false, fires: false },
    { name: "workspaces already exist", workspaces: 1, seen: false, agentChat: false, lazy: false, fires: false },
    { name: "both agent-chat flags are on", workspaces: 0, seen: false, agentChat: true, lazy: true, fires: false },
    { name: "only enableAgentChat is on", workspaces: 0, seen: false, agentChat: true, lazy: false, fires: true },
    { name: "only enableLazyWorkspaceCreation is on", workspaces: 0, seen: false, agentChat: false, lazy: true, fires: true },
  ];

  it.each((["openProject", "cloneProject"] as const).flatMap((action) =>
    cases.map((c) => ({ action, ...c })),
  ))("$action: fires=$fires when $name", async ({ action, workspaces, seen, agentChat, lazy, fires }) => {
    useAppStore.setState({
      appState: makeAppState(workspaces ? [makeWs("ws-existing")] : []),
    });
    useUIStore.setState({ hasSeenOnboarding: seen });
    useFeatureFlags.setState({ enableAgentChat: agentChat, enableLazyWorkspaceCreation: lazy });

    const { result } = renderHook(() => useProjectActions());
    let folder = "";
    await act(async () => {
      folder = await actions[action](result.current);
    });

    expect(useUIStore.getState().onboardingProjectDir).toBe(fires ? folder : null);
    // The workspace is created either way — the gate only suppresses the wizard.
    expect(mockCreateEmptyWorkspace).toHaveBeenCalledWith(folder);
    expect(mockActivateWorkspace).toHaveBeenCalledWith("ws-new");
  });

  it("early-returns without effects when folder picker is cancelled", async () => {
    mockPickFolderDialog.mockResolvedValue(null);
    useAppStore.setState({ appState: makeAppState([]) });

    const { result } = renderHook(() => useProjectActions());
    const res = await act(async () => result.current.openProject());

    expect(res).toEqual({ success: false });
    expect(mockCreateEmptyWorkspace).not.toHaveBeenCalled();
    expect(useUIStore.getState().onboardingProjectDir).toBeNull();
  });

  describe("integration — the full re-trap scenario", () => {
    it("second openProject after skip does not re-arm onboarding", async () => {
      // Scenario: truly first-time user opens project #1, skips onboarding,
      // closes all workspaces, opens project #2. Onboarding must not re-fire.
      mockPickFolderDialog.mockResolvedValueOnce("/home/user/p1");
      useAppStore.setState({ appState: makeAppState([]) });

      const { result } = renderHook(() => useProjectActions());

      // First open triggers onboarding.
      await act(async () => {
        await result.current.openProject();
      });
      expect(useUIStore.getState().onboardingProjectDir).toBe("/home/user/p1");

      // User clicks skip → setOnboardingProjectDir(null) → flag flips true.
      act(() => {
        useUIStore.getState().setOnboardingProjectDir(null);
      });
      expect(useUIStore.getState().hasSeenOnboarding).toBe(true);

      // User closes all workspaces (simulate empty list again).
      useAppStore.setState({ appState: makeAppState([]) });

      // Second openProject MUST NOT re-trigger onboarding.
      mockPickFolderDialog.mockResolvedValueOnce("/home/user/p2");
      await act(async () => {
        await result.current.openProject();
      });
      expect(useUIStore.getState().onboardingProjectDir).toBeNull();
    });
  });
});

describe("openProjectAtPath", () => {
  it("opens a known folder without the picker", async () => {
    useAppStore.setState({ appState: makeAppState([makeWs("ws-1")]) });
    const result = await openProjectAtPath("/home/user/parser");
    expect(result).toEqual({ success: true, path: "/home/user/parser", name: "parser" });
    expect(mockPickFolderDialog).not.toHaveBeenCalled();
    expect(vi.mocked(dbAddRecentProject)).toHaveBeenCalledWith("/home/user/parser", "parser");
    expect(mockCreateEmptyWorkspace).toHaveBeenCalledWith("/home/user/parser");
    expect(mockActivateWorkspace).toHaveBeenCalledWith("ws-new");
  });
});

describe("createProjectFlow", () => {
  it("creates the repo and opens it like any other project", async () => {
    vi.mocked(createEmptyRepo).mockResolvedValue("/home/user/Projects/habits");
    useAppStore.setState({ appState: makeAppState([makeWs("ws-existing")]) });

    const result = await createProjectFlow("/home/user/Projects", "habits");

    expect(createEmptyRepo).toHaveBeenCalledWith("/home/user/Projects", "habits");
    expect(mockCreateEmptyWorkspace).toHaveBeenCalledWith("/home/user/Projects/habits");
    expect(mockActivateWorkspace).toHaveBeenCalledWith("ws-new");
    expect(result).toEqual({ path: "/home/user/Projects/habits", name: "habits" });
  });

  it("opens on a focused chat draft holding the description, without sending it", async () => {
    vi.mocked(createEmptyRepo).mockResolvedValue("/home/user/Projects/habits");
    useAppStore.setState({ appState: makeAppState([makeWs("ws-existing")]) });
    // The draft must be on screen before the workspace is activated, or the
    // empty-workspace hook launches a second, blank chat there.
    let activeDraftAtActivation: string | null = "unset";
    mockActivateWorkspace.mockImplementation(async () => {
      activeDraftAtActivation = useChatDraftStore.getState().activeDraftId;
    });

    await createProjectFlow("/home/user/Projects", "habits", "A habit tracker");

    const drafts = useChatDraftStore.getState();
    const draft = drafts.activeDraftId ? drafts.draftsById[drafts.activeDraftId] : null;
    expect(draft?.target).toEqual({ kind: "existing_workspace", workspaceId: "ws-new" });
    expect(draft?.inputDraft).toBe("A habit tracker");
    expect(draft?.checkoutMode).toBe("current");
    expect(draft?.promoting).toBe(false);
    expect(activeDraftAtActivation).toBe(drafts.activeDraftId);
    expect(useDraftComposerFocusStore.getState().request?.draftId).toBe(draft?.draftId);
  });
});

describe("phone project destinations", () => {
  beforeEach(() => {
    mockMobileLayout();
    document.documentElement.dataset.mobile = "true";
    useMobileNavigationStore.setState({ home: true });
    useChatDraftStore.setState({
      activeDraftId: null, activeHomeDraftId: null, projectDraftIdByPath: {}, draftsById: {},
    });
    useAppStore.setState({ appState: makeAppState([]), pendingActiveWorkspaceId: null });
  });
  afterEach(() => {
    delete document.documentElement.dataset.mobile;
    vi.unstubAllGlobals();
    useAppStore.setState({ pendingActiveWorkspaceId: null });
  });

  it("opens a project from the list without moving the hidden draft into that project", async () => {
    const state = useChatDraftStore.getState();
    const draft = state.getOrCreateHomeDraft({ lockedToHome: true });
    state.updateDraftInput(draft.draftId, "A different idea");
    state.setActiveDraft(draft.draftId);
    await openProjectAtPath("/projects/new");
    expect(useMobileNavigationStore.getState().home).toBe(false);
    const next = useChatDraftStore.getState();
    expect(next.activeDraftId).toBeNull();
    expect(next.draftsById[draft.draftId]).toMatchObject({
      target: { kind: "home" }, inputDraft: "A different idea",
    });
    expect(useUIStore.getState().onboardingProjectDir).toBeNull();
  });

  it("keeps the visible composer and points it at the project chosen for it", async () => {
    const state = useChatDraftStore.getState();
    const draft = state.getOrCreateHomeDraft({ lockedToHome: true });
    state.updateDraftInput(draft.draftId, "Update this project");
    state.setActiveDraft(draft.draftId);
    useMobileNavigationStore.setState({ home: false });
    await openProjectAtPath("/projects/chosen");
    const next = useChatDraftStore.getState();
    expect(next.activeDraftId).toBe(draft.draftId);
    expect(next.draftsById[draft.draftId]).toMatchObject({
      target: { kind: "project", projectPath: "/projects/chosen" }, inputDraft: "Update this project",
    });
  });

  it("adds a completed background clone without leaving a draft for another project", async () => {
    const state = useChatDraftStore.getState();
    const draft = state.getOrCreateProjectDraft("/projects/current");
    state.setActiveDraft(draft.draftId);
    state.updateDraftInput(draft.draftId, "Continue here");
    useMobileNavigationStore.setState({ home: false });
    mockGitCloneRepo.mockResolvedValueOnce("/projects/new");
    await cloneProjectFlow("https://example.com/new.git", "/projects/new", () => false);
    expect(mockCreateEmptyWorkspace).toHaveBeenCalledWith("/projects/new", { select: false });
    expect(mockActivateWorkspace).not.toHaveBeenCalled();
    expect(useChatDraftStore.getState().activeDraftId).toBe(draft.draftId);
  });
});

describe("pointHomeDraftAt", () => {
  it("aims the home draft on screen at the new project", () => {
    const drafts = useChatDraftStore.getState();
    const draft = drafts.getOrCreateHomeDraft();
    drafts.setActiveDraft(draft.draftId);
    pointHomeDraftAt("/home/user/Projects/app");
    expect(useChatDraftStore.getState().draftsById[draft.draftId].target).toEqual({
      kind: "project",
      projectPath: "/home/user/Projects/app",
    });
  });

  it("also aims a home-only draft, since adding a project is explicit", () => {
    const drafts = useChatDraftStore.getState();
    const draft = drafts.getOrCreateHomeDraft({ lockedToHome: true });
    drafts.setActiveDraft(draft.draftId);
    pointHomeDraftAt("/home/user/Projects/app");
    expect(useChatDraftStore.getState().draftsById[draft.draftId].target).toEqual({
      kind: "project",
      projectPath: "/home/user/Projects/app",
    });
  });

  it("leaves a draft already aimed at a workspace alone", () => {
    const drafts = useChatDraftStore.getState();
    const draft = drafts.getOrCreateHomeDraft();
    drafts.updateDraftTarget(draft.draftId, { kind: "existing_workspace", workspaceId: "ws-1" });
    drafts.setActiveDraft(draft.draftId);
    pointHomeDraftAt("/home/user/Projects/app");
    expect(useChatDraftStore.getState().draftsById[draft.draftId].target).toEqual({
      kind: "existing_workspace",
      workspaceId: "ws-1",
    });
  });
});
