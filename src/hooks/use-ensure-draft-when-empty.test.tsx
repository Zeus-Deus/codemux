/// <reference types="@testing-library/jest-dom/vitest" />
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";

let enableAgentChatFlag = false;
let enableLazyFlag = false;
let flagsLoaded = false;
let appStateSnapshot: unknown = null;
let homeDirSnapshot: string | null = null;

vi.mock("@/stores/feature-flags", () => ({
  useFeatureFlags: vi.fn((selector) =>
    selector({
      enableAgentChat: enableAgentChatFlag,
      enableLazyWorkspaceCreation: enableLazyFlag,
      loaded: flagsLoaded,
    }),
  ),
}));

vi.mock("@/stores/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/stores/app-store")>(),
  useAppStore: Object.assign(
    vi.fn((selector) =>
      selector({ appState: appStateSnapshot, homeDir: homeDirSnapshot }),
    ),
    {
      getState: () => ({
        appState: appStateSnapshot,
        homeDir: homeDirSnapshot,
      }),
    },
  ),
  useHomeDir: () => homeDirSnapshot,
}));

vi.mock("@/tauri/commands", () => ({
  agentChatCreatePane: vi.fn().mockResolvedValue("pane-new"),
}));

import { useEnsureDraftWhenEmpty } from "./use-ensure-draft-when-empty";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { agentChatCreatePane } from "@/tauri/commands";
import {
  noteLocalActivationFallback,
  noteLocalWorkspaceActivation,
  resetLocalWorkspaceActivations,
} from "@/lib/local-activation";

const terminalSurface = {
  surface_id: "surf-1",
  root: {
    kind: "terminal",
    pane_id: "pane-t",
    session_id: "sess-1",
    title: "term",
  },
};

const emptySplitSurface = {
  surface_id: "surf-empty",
  root: {
    kind: "split",
    pane_id: "s-empty",
    direction: "horizontal",
    child_sizes: [],
    children: [],
  },
};

function resetDraftStore() {
  useChatDraftStore.setState({
    draftsById: {},
    activeHomeDraftId: null,
    projectDraftIdByPath: {},
    activeDraftId: null,
  });
}

function enableFlags() {
  enableAgentChatFlag = true;
  enableLazyFlag = true;
  flagsLoaded = true;
}

function activeWorkspace(
  workspaceId: string,
  empty: boolean,
  fields: Record<string, unknown> = {},
) {
  return {
    active_workspace_id: workspaceId,
    workspaces: [
      {
        workspace_id: workspaceId,
        active_surface_id: empty ? "surf-empty" : "surf-1",
        surfaces: [empty ? emptySplitSurface : terminalSurface],
        ...fields,
      },
    ],
  };
}

const project = (root: string) => ({ project_root: root, cwd: root });

describe("useEnsureDraftWhenEmpty", () => {
  beforeEach(() => {
    enableAgentChatFlag = false;
    enableLazyFlag = false;
    flagsLoaded = false;
    appStateSnapshot = null;
    homeDirSnapshot = null;
    vi.mocked(agentChatCreatePane).mockClear();
    resetDraftStore();
    resetLocalWorkspaceActivations();
  });

  const noWorkspaces = { active_workspace_id: "", workspaces: [] };

  it.each([
    ["app state is still null", {}, null],
    ["feature flags are still loading", { flagsLoaded: false }, noWorkspaces],
    ["agent_chat flag is OFF", { enableAgentChatFlag: false }, noWorkspaces],
    ["lazy flag is OFF (legacy Home path is gone)", { enableLazyFlag: false }, noWorkspaces],
    ["the restored workspace has a real pane (session-restore wins)", {}, activeWorkspace("ws-restored", false)],
  ] as const)("does nothing while %s", (_name, flags, snapshot) => {
    enableFlags();
    if ("flagsLoaded" in flags) flagsLoaded = flags.flagsLoaded;
    if ("enableAgentChatFlag" in flags) enableAgentChatFlag = flags.enableAgentChatFlag;
    if ("enableLazyFlag" in flags) enableLazyFlag = flags.enableLazyFlag;
    appStateSnapshot = snapshot;
    renderHook(() => useEnsureDraftWhenEmpty());
    expect(useChatDraftStore.getState().activeDraftId).toBeNull();
  });

  it.each([
    ["no active workspace exists", null, noWorkspaces],
    ["the active workspace's surface has no panes", null, activeWorkspace("ws-restored", true)],
    ["active_workspace_id points to a missing workspace", null, { active_workspace_id: "ws-stale", workspaces: [] }],
    ["the active empty workspace IS home-rooted (legacy path)", "/home/user", activeWorkspace("ws-home", true, project("/home/user"))],
    ["homeDir has not resolved yet, even for a project root", null, activeWorkspace("ws-mystery", true, project("/projects/foo"))],
    ["an ad-hoc workspace's cwd is $HOME (no project_root)", "/home/user", activeWorkspace("ws-adhoc-home", true, { project_root: null, cwd: "/home/user" })],
  ] as const)("creates a Home draft when %s", (_name, homeDir, snapshot) => {
    enableFlags();
    homeDirSnapshot = homeDir;
    appStateSnapshot = snapshot;
    renderHook(() => useEnsureDraftWhenEmpty());

    const state = useChatDraftStore.getState();
    expect(state.activeHomeDraftId).not.toBeNull();
    expect(state.activeDraftId).toBe(state.activeHomeDraftId);
    expect(agentChatCreatePane).not.toHaveBeenCalled();
  });

  it("does not stack duplicate drafts when the hook re-renders", () => {
    enableFlags();
    appStateSnapshot = noWorkspaces;
    const { rerender } = renderHook(() => useEnsureDraftWhenEmpty());
    const firstId = useChatDraftStore.getState().activeHomeDraftId;
    rerender();
    rerender();
    expect(useChatDraftStore.getState().activeHomeDraftId).toBe(firstId);
    expect(
      Object.keys(useChatDraftStore.getState().draftsById),
    ).toHaveLength(1);
  });

  it("creates a Home draft when workspaces transition from 1 to 0 at runtime (close-all regression)", () => {
    enableFlags();
    appStateSnapshot = activeWorkspace("ws-1", false);
    const { rerender } = renderHook(() => useEnsureDraftWhenEmpty());
    expect(useChatDraftStore.getState().activeDraftId).toBeNull();

    appStateSnapshot = noWorkspaces;
    rerender();

    const state = useChatDraftStore.getState();
    expect(state.activeHomeDraftId).not.toBeNull();
    expect(state.activeDraftId).toBe(state.activeHomeDraftId);
  });

  it("does not overwrite an already-active draft when workspaces hit zero", () => {
    enableFlags();
    const existing = useChatDraftStore.getState().getOrCreateHomeDraft();
    useChatDraftStore.getState().setActiveDraft(existing.draftId);
    appStateSnapshot = noWorkspaces;
    renderHook(() => useEnsureDraftWhenEmpty());
    expect(useChatDraftStore.getState().activeDraftId).toBe(existing.draftId);
    expect(
      Object.keys(useChatDraftStore.getState().draftsById),
    ).toHaveLength(1);
  });

  it("spawns one agent_chat pane (NOT a Home draft) for an empty project workspace, even across re-renders", () => {
    enableFlags();
    homeDirSnapshot = "/home/user";
    appStateSnapshot = activeWorkspace("ws-foo-master", true, project("/projects/foo"));
    const { rerender } = renderHook(() => useEnsureDraftWhenEmpty());
    expect(useChatDraftStore.getState().activeDraftId).toBeNull();
    expect(agentChatCreatePane).toHaveBeenCalledTimes(1);
    expect(agentChatCreatePane).toHaveBeenCalledWith(
      "ws-foo-master",
      "claude",
      null,
    );
    // Repeated fires while the spawn is in-flight must NOT produce
    // more Tauri calls — the in-flight ref is the guard.
    rerender();
    rerender();
    expect(agentChatCreatePane).toHaveBeenCalledTimes(1);
  });

  it("does NOT re-spawn when only an irrelevant workspace field changes (perf — fingerprint guard)", () => {
    enableFlags();
    homeDirSnapshot = "/home/user";
    appStateSnapshot = activeWorkspace("ws-foo", true, { ...project("/projects/foo"), git_branch: "main" });
    const { rerender } = renderHook(() => useEnsureDraftWhenEmpty());
    expect(agentChatCreatePane).toHaveBeenCalledTimes(1);

    // Backend tick: same fingerprint fields, different git_branch and a
    // new snapshot reference. The contract: zero extra Tauri calls.
    appStateSnapshot = activeWorkspace("ws-foo", true, { ...project("/projects/foo"), git_branch: "feature-x" });
    rerender();
    expect(agentChatCreatePane).toHaveBeenCalledTimes(1);
  });

  it("does not spawn a pane for an empty project workspace that became active without a local activation", () => {
    enableFlags();
    homeDirSnapshot = "/home/user";
    appStateSnapshot = activeWorkspace("ws-mine", false, project("/projects/mine"));
    const { rerender } = renderHook(() => useEnsureDraftWhenEmpty());
    expect(agentChatCreatePane).not.toHaveBeenCalled();

    appStateSnapshot = activeWorkspace("ws-theirs", true, project("/projects/theirs"));
    rerender();

    expect(agentChatCreatePane).not.toHaveBeenCalled();
    expect(useChatDraftStore.getState().activeDraftId).toBeNull();
  });

  it.each([
    ["a post-boot workspace once THIS client records the activation", () => noteLocalWorkspaceActivation("ws-next")],
    ["the workspace the backend fell back to after THIS client closed one", () => noteLocalActivationFallback()],
  ])("spawns for %s", (_name, noteActivation) => {
    enableFlags();
    homeDirSnapshot = "/home/user";
    appStateSnapshot = activeWorkspace("ws-mine", false, project("/projects/mine"));
    const { rerender } = renderHook(() => useEnsureDraftWhenEmpty());

    noteActivation();
    appStateSnapshot = activeWorkspace("ws-next", true, project("/projects/next"));
    rerender();

    expect(agentChatCreatePane).toHaveBeenCalledTimes(1);
    expect(agentChatCreatePane).toHaveBeenCalledWith("ws-next", "claude", null);
  });
});
