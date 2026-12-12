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

/** A snapshot whose single active workspace is empty or has a real pane. */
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
    // Locally-activated ids live in a module-level set for the whole
    // session; clear it so tests don't inherit each other's claims.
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
    // Without a known homeDir we cannot distinguish Home from project
    // workspaces. The safer default is the legacy Home-draft path; once
    // homeDir lands, subsequent effect fires can reclassify.
    ["homeDir has not resolved yet, even for a project root", null, activeWorkspace("ws-mystery", true, project("/projects/foo"))],
    // Some workspaces (historically ad-hoc terminal workspaces) have a null
    // project_root. Treat cwd as the authoritative root.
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
    // Idempotent: the single-slot rule on the draft store means the
    // second-pass getOrCreateHomeDraft returns the same draft, so
    // activeDraftId stays stable and only one entry exists.
    expect(useChatDraftStore.getState().activeHomeDraftId).toBe(firstId);
    expect(
      Object.keys(useChatDraftStore.getState().draftsById),
    ).toHaveLength(1);
  });

  it("creates a Home draft when workspaces transition from 1 to 0 at runtime (close-all regression)", () => {
    enableFlags();
    // Start: one workspace, one real pane — no draft should fire.
    appStateSnapshot = activeWorkspace("ws-1", false);
    const { rerender } = renderHook(() => useEnsureDraftWhenEmpty());
    expect(useChatDraftStore.getState().activeDraftId).toBeNull();

    // User closes the last workspace → workspaces array empties.
    appStateSnapshot = noWorkspaces;
    rerender();

    // Hook re-fires (no firedRef guard) and creates a Home draft,
    // so AppShell renders WorkspaceMain → DraftChatSurface instead
    // of the full-screen EmptyState.
    const state = useChatDraftStore.getState();
    expect(state.activeHomeDraftId).not.toBeNull();
    expect(state.activeDraftId).toBe(state.activeHomeDraftId);
  });

  it("does not overwrite an already-active draft when workspaces hit zero", () => {
    enableFlags();
    // User is already on a draft (e.g., they clicked "+" then closed
    // some workspace elsewhere).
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
    // Project workspace on master with no panes — the scenario the
    // user hit when clicking the default-branch worktree in the
    // sidebar. Without this branch the legacy Home-draft fallback
    // would paint "What should we do today?" over their workspace.
    appStateSnapshot = activeWorkspace("ws-foo-master", true, project("/projects/foo"));
    const { rerender } = renderHook(() => useEnsureDraftWhenEmpty());
    // Home draft must NOT be created for a project workspace.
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
    // Regression guard for the audit-pass fix that switched this hook
    // from a `[appState]` dep array to a primitive-fingerprint
    // selector. Without the fingerprint, every backend
    // `app-state-changed` tick (agent tokens, git polls, hook events)
    // re-ran the effect body — walking surface trees and doing
    // workspace lookups for nothing. The fingerprint is built from
    // `(active_workspace_id, hasPane, project_root)` — `git_branch`
    // is intentionally NOT in it.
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
    // First render adopts whatever is active at boot. Give it a
    // workspace that already has a pane so nothing spawns here.
    appStateSnapshot = activeWorkspace("ws-mine", false, project("/projects/mine"));
    const { rerender } = renderHook(() => useEnsureDraftWhenEmpty());
    expect(agentChatCreatePane).not.toHaveBeenCalled();

    // Another client (desktop window, remote web client) creates a
    // workspace and switches to it. `active_workspace_id` is shared, so
    // the switch lands in OUR snapshot too — but that client is already
    // launching the pane. Spawning one from here duplicates it.
    appStateSnapshot = activeWorkspace("ws-theirs", true, project("/projects/theirs"));
    rerender();

    expect(agentChatCreatePane).not.toHaveBeenCalled();
    // And no consolation Home draft either — the workspace isn't ours
    // to decide anything about.
    expect(useChatDraftStore.getState().activeDraftId).toBeNull();
  });

  it.each([
    // The user clicked this workspace in OUR window — the one activation
    // path records it before the snapshot catches up.
    ["a post-boot workspace once THIS client records the activation", () => noteLocalWorkspaceActivation("ws-next")],
    // Closing or archiving the active workspace never calls
    // `activateWorkspace`: the backend picks the next workspace itself.
    // The command wrapper leaves this marker so the fallback still counts
    // as ours.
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
