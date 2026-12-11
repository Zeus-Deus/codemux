/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";

// ── Module mocks ──

const workflowLaunch = vi.hoisted(() => vi.fn());
vi.mock("@/components/workflows/launch-chat-workflow", () => ({ launchChatWorkflow: workflowLaunch }));

vi.mock("@/tauri/commands", () => ({
  listSkills: vi.fn().mockResolvedValue({ skills: [], errors: [] }),
  listChatSlashCommands: vi.fn().mockResolvedValue([]),
  startSkillsWatcher: vi.fn().mockResolvedValue(0),
  getHomeDir: vi.fn().mockResolvedValue("/home/user"),
  // ProjectPicker reads these when its popover opens. Render-only
  // tests never trigger the popover, so these stay quiet.
  dbGetRecentProjects: vi.fn().mockResolvedValue([]),
  dbGetUiState: vi.fn().mockResolvedValue(null),
  // Post-"New worktree" dispatch: activateWorkspace fires after the
  // helper resolves. create_pane + start_session are called inside
  // `materializeAndSend`; assertions below verify both ran with the
  // workspace's real cwd (NOT null), closing the session_not_found
  // race.
  activateWorkspace: vi.fn().mockResolvedValue(undefined),
  agentChatCreatePane: vi.fn().mockResolvedValue("pane-new"),
  agentChatStartSession: vi.fn().mockResolvedValue("thread-echo"),
  // A send checks provider readiness before creating anything; report a
  // healthy provider so the submit flow proceeds unless a test says not.
  agentChatProviderHealth: vi.fn().mockResolvedValue({
    provider: "claude",
    status: "ready",
    installed: true,
    message: null,
    version: "test",
  }),
  openProviderLoginTerminal: vi.fn().mockResolvedValue(undefined),
  getOrCreateHomeWorkspace: vi.fn().mockResolvedValue("ws-home"),
  // MCP warmup fired on the draft surface mount; no-op in tests. Image
  // staging commands are imported by the image-staging helper but only
  // invoked when a test stages an image (none here).
  primeChatMcp: vi.fn().mockResolvedValue(undefined),
  stageChatImage: vi
    .fn()
    .mockResolvedValue({ path: "/staging/x.png", media_type: "image/png" }),
  discardStagedChatImage: vi.fn().mockResolvedValue(undefined),
  readChatImage: vi
    .fn()
    .mockResolvedValue({ bytes: new Uint8Array(), media_type: "image/png" }),
  agentChatListSessionMentions: vi.fn().mockResolvedValue([]),
  agentChatGetSessionContext: vi.fn(),
  // Step 8 Stage 2 — Composer's mention popup useEffect calls
  // `listProjectFiles` whenever `@` is open; default to an empty
  // resolution so the popup-not-opened tests don't flap.
  // `readFileForAttachment` is exercised by the attachment-wiring
  // regression below.
  listProjectFiles: vi.fn().mockResolvedValue([]),
  readFileForAttachment: vi.fn().mockResolvedValue({
    absolutePath: "/repo/src/components/chat/Composer.tsx",
    relativePath: "src/components/chat/Composer.tsx",
    lineCount: 421,
    bytes: 16384,
    language: "tsx",
    isText: true,
    content: "// composer body\n",
    truncated: false,
    outline: null,
  }),
  // Step 9 Stage 4 — Composer mounts `useMcpRuntime` and the `+`
  // popup MCP submode reads `listMcpServers`. Stub both as no-ops
  // so render-only tests don't reach into a broken Tauri shim.
  getMcpRuntimeStatus: vi.fn().mockResolvedValue([]),
  setMcpDisabledIds: vi.fn().mockResolvedValue(undefined),
  listMcpServers: vi.fn().mockResolvedValue([]),
  MCP_STATUS_CHANGED_EVENT: "mcp-status-changed",
  MCP_CODEMUX_SELF_ID: "codemux-self",
  // The device list; tests that drive a reload override it.
  hostsList: vi.fn().mockResolvedValue([]),
}));

// The empty home's "Open project" button; resolved per test.
const { openProjectMock } = vi.hoisted(() => ({ openProjectMock: vi.fn() }));
vi.mock("@/hooks/use-project-actions", () => ({
  useProjectActions: () => ({ openProject: openProjectMock, openCloneDialog: vi.fn() }),
  openProjectAtPath: vi.fn(),
}));

vi.mock("@/lib/agent-chat/materialize", () => ({
  materializeAndSend: vi.fn(),
}));

vi.mock("@/lib/toast", () => ({
  toast: {
    error: vi.fn(),
    warning: vi.fn(),
  },
}));

// Interaction-trace pane markers — spy on markPaneReady so the draft
// surface's readiness mark is assertable without a live trace harness.
vi.mock("@/lib/perf/interaction-trace", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/perf/interaction-trace")>();
  return { ...actual, markPaneReady: vi.fn() };
});

// Provider capabilities — minimal stub. Selectors pull null when the
// store has no entry, which renders a disabled "unavailable" state on
// the pickers; that's fine for these tests. The hook is invoked two
// ways: with a selector function (legacy callers) and bare (the new
// `MultiProviderModelPicker` reads the full state). Handle both.
const STUB_CAP_STATE = {
  claude: null,
  codex: null,
  cursor: null,
  grok: null,
  opencode: null,
  claudeError: null,
  codexError: null,
  cursorError: null,
  grokError: null,
  opencodeError: null,
  refresh: vi.fn(),
};
const refreshCapabilitiesForIntent = vi.hoisted(() => vi.fn((..._args: unknown[]) => Promise.resolve()));
vi.mock("@/stores/provider-capabilities-store", () => ({
  useProviderCapabilities: Object.assign(
    vi.fn((selector?: (s: unknown) => unknown) =>
      typeof selector === "function" ? selector(STUB_CAP_STATE) : STUB_CAP_STATE,
    ),
    // `capability-defaults` reads the store synchronously via
    // `.getState()`. Return the same null-capability shape the hook
    // selector returns, so downstream fallbacks kick in.
    { getState: () => STUB_CAP_STATE },
  ),
  selectCapabilities: () => null,
  selectError: () => null,
  selectModel: () => null,
  refreshProviderCapabilitiesForIntent: (...args: unknown[]) =>
    refreshCapabilitiesForIntent(...args),
}));

// Picker favorites store — drafts now use the multi-provider picker
// which subscribes to the favorites list. Empty array keeps the
// picker's sort path on the fallback branch.
vi.mock("@/stores/picker-favorites-store", () => ({
  pickerFavoriteKey: (provider: string, modelId: string) =>
    `${provider}::${modelId}`,
  usePickerFavorites: Object.assign(
    vi.fn((selector?: (s: unknown) => unknown) => {
      const state = {
        favorites: [],
        toggle: vi.fn(),
        isFavorite: () => false,
        getKey: (p: string, m: string) => `${p}::${m}`,
      };
      return typeof selector === "function" ? selector(state) : state;
    }),
    {
      getState: () => ({
        favorites: [],
        toggle: vi.fn(),
        isFavorite: () => false,
        getKey: (p: string, m: string) => `${p}::${m}`,
      }),
    },
  ),
}));

// Stub ThreadScopeRow — the real one owns three popovers (device /
// checkout / branch) each with their own store subscriptions and
// Tauri round-trips; DraftChatSurface tests care about DISPATCH (what
// gets wired to the draft store / materializeAndSend), not about the
// popovers' own rendering — that lives in ThreadScopeRow.test.tsx. The
// stub records the most recently passed props so individual tests can
// invoke the callbacks directly to exercise the dispatch logic.
type ThreadScopeRowStubProps = {
  projectPath: string | null;
  hostId: number | null;
  onChangeHostId: (hostId: number | null) => void;
  checkoutMode: "current" | "worktree";
  worktreeName: string;
  baseBranch: string;
  disabled?: boolean;
  onChangeCheckoutMode: (mode: "current" | "worktree") => void;
  onChangeWorktreeName: (name: string) => void;
  onChangeBaseBranch: (branch: string) => void;
};
const lastThreadScopeRowProps: { current: ThreadScopeRowStubProps | null } = {
  current: null,
};
vi.mock("@/components/chat/pickers/ThreadScopeRow", async (importOriginal) => ({
  // The strip geometry is shared with the composer chin a sent draft shows.
  ...(await importOriginal<typeof import("@/components/chat/pickers/ThreadScopeRow")>()),
  ThreadScopeRow: (props: ThreadScopeRowStubProps) => {
    lastThreadScopeRowProps.current = props;
    return (
      <button
        data-testid="thread-scope-row-stub"
        data-project-path={props.projectPath ?? ""}
        data-checkout-mode={props.checkoutMode}
        data-base-branch={props.baseBranch}
        data-host-id={props.hostId ?? ""}
      >
        scope:{props.projectPath ?? "home"}
      </button>
    );
  },
}));

// The headline's project picker — the real popover's project list is
// covered by ProjectScopePopover.test.tsx. The stub renders the trigger
// and records the wiring.
type ProjectScopePopoverStubProps = {
  trigger: import("react").ReactElement;
  onChangeTarget: (t: import("@/stores/chat-draft-store").DraftTarget) => void;
  isHome: boolean;
  activeProjectPath: string | null;
};
const lastProjectScopePopoverProps: {
  current: ProjectScopePopoverStubProps | null;
} = { current: null };
vi.mock("@/components/chat/pickers/ProjectScopePopover", () => ({
  ProjectScopePopover: (props: ProjectScopePopoverStubProps) => {
    lastProjectScopePopoverProps.current = props;
    return <span data-testid="project-scope-popover-stub">{props.trigger}</span>;
  },
}));

import { DraftChatSurface } from "./DraftChatSurface";
import { materializeAndSend } from "@/lib/agent-chat/materialize";
import { markPaneReady } from "@/lib/perf/interaction-trace";
import { toast } from "@/lib/toast";
import {
  agentChatGetSessionContext,
  agentChatProviderHealth,
  hostsList,
  type HostView,
  listSkills,
  listChatSlashCommands,
  listProjectFiles,
  openProviderLoginTerminal,
  readFileForAttachment,
  type Skill,
} from "@/tauri/commands";
import { emptyHealthSlot, useProviderHealth } from "@/stores/provider-health-store";
import { useSkillsStore } from "@/stores/skills-store";
import { useProviderCommandsStore } from "@/stores/provider-commands-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useDraftComposerFocusStore } from "@/stores/draft-composer-focus-store";
import { useAgentChatStore } from "@/stores/agent-chat-store";
import { useAppStore } from "@/stores/app-store";
import { useFeatureFlags } from "@/stores/feature-flags";
import { useUIStore } from "@/stores/ui-store";
import type { AppStateSnapshot } from "@/tauri/types";
import { __resetHostsStoreForTests, useHostsStore } from "@/stores/hosts-store";
import { host } from "@/components/devices/host-fixtures.test-utils";

afterEach(() => cleanup());

function resetStores() {
  useChatDraftStore.setState({
    draftsById: {},
    activeHomeDraftId: null,
    projectDraftIdByPath: {},
    activeDraftId: null,
  });
  useAgentChatStore.setState({ threads: {} });
  useSkillsStore.setState({ skills: [], loaded: false, loading: false, error: null,
    disabledIds: [], inventoryCache: {}, inFlightContexts: {}, activeContextKey: null,
    includePlugins: true, cacheGeneration: 0 });
  useProviderCommandsStore.getState().invalidate();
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
  vi.mocked(agentChatProviderHealth).mockReset().mockResolvedValue({
    provider: "claude",
    status: "ready",
    installed: true,
    message: null,
    version: "test",
  });
  vi.mocked(listSkills).mockReset().mockResolvedValue({ skills: [], errors: [] });
  vi.mocked(listChatSlashCommands).mockClear();
  // homeDir is normally hydrated at App mount; seed it here so the
  // DraftChatSurface's seed effect and submit-time home-cwd resolver
  // see a populated value straight away (they no longer roundtrip via
  // getHomeDir()).
  useAppStore.setState({ appState: null, homeDir: "/home/user" });
  useUIStore.setState({
    showNewWorkspaceDialog: false,
    newWorkspaceProjectDir: null,
  });
  // These cases exercise the legacy (CLI opt-out) chrome, where the
  // surface renders its own pane-header band. The store now boots
  // with the flag ON to match the backend default, so pin it OFF
  // here; the one GUI-chrome case below opts back in explicitly.
  useFeatureFlags.setState({
    enableAgentChat: false,
    enableLazyWorkspaceCreation: false,
  });
  lastThreadScopeRowProps.current = null;
  lastProjectScopePopoverProps.current = null;
  __resetHostsStoreForTests();
}

function renderSurface() {
  return render(
    <TooltipProvider>
      <DraftChatSurface />
    </TooltipProvider>,
  );
}

/**
 * Utility classes that would narrow or shift the composer column if they
 * showed up on an ancestor of the composer's own rails. Guards against:
 *   - `max-w-*` (including arbitrary values like `max-w-[760px]`)
 *   - horizontal padding: `px|pl|pr|ps|pe-*`
 *   - horizontal margins: `mx|ml|mr|ms|me-*` (incl. negative)
 *   - any explicit width other than `w-full` / `w-auto` — `w-96`,
 *     `w-[760px]`, `w-fit`, …
 *   - `basis-*` other than `basis-full` / `basis-auto`
 * Only `w-full`/`w-auto`, vertical spacing, and layout classes
 * (`flex`, `min-h-0`, `overflow-*`, `bg-*`, …) are allowed through.
 */
const HORIZONTAL_INSET_CLASS = /^-?[pm](?:x|l|r|s|e)-/;

function narrowsComposerColumn(token: string): boolean {
  // Strip variant prefixes (`md:`, `dark:`, `group-hover:`) so
  // `md:max-w-lg` is caught too. Arbitrary values (`[a:b]`) start with
  // `[` and are left alone.
  const cls = token.replace(/^(?:[a-z][\w-]*:)+/, "");
  if (HORIZONTAL_INSET_CLASS.test(cls)) return true;
  if (cls.startsWith("max-w-")) return true;
  if (cls.startsWith("w-")) return cls !== "w-full" && cls !== "w-auto";
  if (cls.startsWith("basis-")) {
    return cls !== "basis-full" && cls !== "basis-auto";
  }
  return false;
}

/** The pending view's inset mirroring the live pane's frame. */
const PANE_FRAME_INSET = new Set(["p-0.5", "p-px"]);

function columnNarrowingClasses(className: string): string[] {
  return className.split(/\s+/).filter(Boolean).filter(narrowsComposerColumn);
}

/** An active, project-rooted sidebar workspace — the context the home-draft
 *  seed effect and submit salvage re-target to. */
function seedActiveProjectWorkspace(overrides: Record<string, unknown> = {}) {
  useAppStore.setState({
    appState: {
      schema_version: 1,
      active_workspace_id: "ws-active",
      workspaces: [
        {
          workspace_id: "ws-active",
          title: "active",
          workspace_type: "standard",
          cwd: "/projects/active",
          project_root: "/projects/active",
          git_branch: "main",
          worktree_path: null,
          tabs: [],
          surfaces: [],
          ...overrides,
        },
      ],
    } as never,
  });
}

describe("DraftChatSurface", () => {
  beforeEach(() => {
    resetStores();
    vi.mocked(materializeAndSend).mockReset();
    vi.mocked(agentChatGetSessionContext).mockReset();
    vi.mocked(toast.error).mockReset();
    vi.mocked(markPaneReady).mockReset();
  });

  it.each(["claude", "codex"] as const)(
    "loads Home and selected-project skills before the first %s prompt",
    async (provider) => {
      const userSkill = { id: "user-skill", name: "user-skill", scope: "user", provider,
        filePath: "/home/user/.agents/skills/user-skill/SKILL.md" } as Skill;
      const projectSkill = { ...userSkill, id: "project-skill", name: "project-skill",
        scope: "project", filePath: "/projects/foo/.agents/skills/project-skill/SKILL.md" } as Skill;
      vi.mocked(listSkills).mockImplementation(async (cwd) => ({
        skills: cwd === "/projects/foo" ? [userSkill, projectSkill] : [userSkill], errors: [],
      }));
      const store = useChatDraftStore.getState();
      const draft = store.getOrCreateHomeDraft();
      store.updateDraftConfig(draft.draftId, { provider, checkoutMode: "worktree" });
      store.setActiveDraft(draft.draftId);
      const { container, queryByTestId, getByTestId } = renderSurface();
      const textarea = container.querySelector("textarea")!;
      fireEvent.change(textarea, { target: { value: "/" } });
      await vi.waitFor(() => expect(queryByTestId("slash-item-skill:user-skill")).not.toBeNull());
      expect(queryByTestId("slash-item-skill:project-skill")).toBeNull();
      expect(listSkills).toHaveBeenCalledWith("/home/user", true, false);
      expect(listChatSlashCommands).toHaveBeenCalledWith(provider, "/home/user", false);

      act(() => store.updateDraftTarget(draft.draftId, { kind: "project", projectPath: "/projects/foo" }));
      await vi.waitFor(() => expect(queryByTestId("slash-item-skill:project-skill")).not.toBeNull());
      expect(materializeAndSend).not.toHaveBeenCalled();
      act(() => store.updateDraftTarget(draft.draftId, { kind: "project", projectPath: "/projects/bar" }));
      expect(queryByTestId("slash-item-skill:project-skill")).toBeNull();
      await vi.waitFor(() => expect(queryByTestId("slash-item-skill:user-skill")).not.toBeNull());
      act(() => store.updateDraftTarget(draft.draftId, { kind: "project", projectPath: "/projects/foo" }));
      await vi.waitFor(() => expect(queryByTestId("slash-item-skill:project-skill")).not.toBeNull());
      fireEvent.click(getByTestId("slash-item-skill:project-skill"));
      expect(useChatDraftStore.getState().draftsById[draft.draftId].inputDraft).toBe("/project-skill ");
      vi.mocked(materializeAndSend).mockResolvedValueOnce({ success: false, error: "test stops before session creation" });
      fireEvent.keyDown(textarea, { key: "Enter" });
      await vi.waitFor(() => expect(materializeAndSend).toHaveBeenCalledOnce());
      const call = vi.mocked(materializeAndSend).mock.calls[0];
      expect(call[2]).toBe("/projects/foo");
      expect(call[4]).toEqual(expect.objectContaining({ skillIds: ["project-skill"] }));
      expect(call[8]).toBe("/projects/foo");
    },
  );

  describe("/workflow as the first message", () => {
    async function projectDraft(text: string) {
      const store = useChatDraftStore.getState();
      const draft = store.getOrCreateHomeDraft();
      store.updateDraftConfig(draft.draftId, { provider: "codex", checkoutMode: "current" });
      store.updateDraftTarget(draft.draftId, { kind: "project", projectPath: "/projects/foo" });
      store.setActiveDraft(draft.draftId);
      const view = renderSurface();
      const textarea = view.container.querySelector("textarea")!;
      fireEvent.change(textarea, { target: { value: text } });
      // A leading-slash message waits for the provider's command catalog.
      await vi.waitFor(() => expect(listChatSlashCommands).toHaveBeenCalled());
      await act(async () => {});
      return { draft, textarea };
    }

    it("creates the chat and launches the workflow in it instead of sending a turn", async () => {
      workflowLaunch.mockReset().mockResolvedValue({ id: "run-1" });
      vi.mocked(materializeAndSend).mockResolvedValueOnce({ success: false, error: "test stops here" });
      const { draft, textarea } = await projectDraft("/workflow review the auth module");
      fireEvent.keyDown(textarea, { key: "Enter" });
      await vi.waitFor(() => expect(materializeAndSend).toHaveBeenCalledOnce());
      const call = vi.mocked(materializeAndSend).mock.calls[0];
      // The goal names the new workspace; the command prefix does not.
      expect(call[1]).toBe("review the auth module");
      const firstTurn = call[10]?.firstTurn;
      expect(firstTurn).toBeTypeOf("function");
      await firstTurn!({ workspaceId: "ws-new", paneId: "pane-new", threadId: draft.threadId });
      expect(workflowLaunch).toHaveBeenCalledWith(expect.objectContaining({
        workspaceId: "ws-new", threadId: draft.threadId, goal: "review the auth module", provider: "codex", anchorEventId: null,
      }));
    });

    it("refuses an attachment that failed to load without creating anything", async () => {
      workflowLaunch.mockReset();
      const { draft, textarea } = await projectDraft("/workflow review @!509");
      act(() => useAgentChatStore.getState().addStagedAttachment(draft.threadId, {
        id: "pr", kind: "pr", ref: "!509", metadata: { label: "#509", error: "gh failed" },
      }));
      fireEvent.keyDown(textarea, { key: "Enter" });
      await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith("An attachment couldn't be loaded", expect.anything()));
      expect(materializeAndSend).not.toHaveBeenCalled();
      expect(workflowLaunch).not.toHaveBeenCalled();
    });

    it("asks for a goal without creating anything", async () => {
      // A trailing space closes the slash popup, as after picking the row.
      const { textarea } = await projectDraft("/workflow ");
      fireEvent.keyDown(textarea, { key: "Enter" });
      await act(async () => {});
      expect(materializeAndSend).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith("Add a goal after /workflow", expect.anything());
    });
  });

  describe("rendering", () => {
    it("renders nothing when no draft is active", () => {
      const { container } = renderSurface();
      expect(container.firstChild).toBeNull();
    });

    it("waits for the agent's input before suggesting a saved prompt be pasted", () => {
      const store = useChatDraftStore.getState();
      const draftId = store.saveWorkspacePrompt("ws-1", "Fix the app", true);
      store.setActiveDraft(draftId);

      const { getByText, getByRole } = renderSurface();

      expect(getByText(/The launch command reached a terminal/)).toHaveTextContent(
        "Paste this prompt only when the agent's input is visible",
      );
      expect(getByRole("button", { name: "Copy prompt" })).toBeInTheDocument();
    });

    it("marks the pane ready on mount so a workspace-switch trace can settle", () => {
      // The draft surface has no transcript to hydrate: it is ready as soon
      // as it mounts. Without this mark a switch that lands on the draft view
      // would close its trace only via the post-paint grace timer.
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      renderSurface();
      // Home draft: no workspace identity yet, so the mark is untargeted.
      expect(markPaneReady).toHaveBeenCalledWith("agent-chat", {
        target: undefined,
      });
    });

    it("fetches the catalog for a draft still waiting on its first model", () => {
      const store = useChatDraftStore.getState();
      const draft = store.getOrCreateHomeDraft();
      useChatDraftStore.setState((s) => ({
        draftsById: {
          ...s.draftsById,
          [draft.draftId]: { ...s.draftsById[draft.draftId], provider: "opencode", model: null, bootstrapModel: true },
        },
      }));
      store.setActiveDraft(draft.draftId);
      refreshCapabilitiesForIntent.mockClear();
      renderSurface();
      expect(refreshCapabilitiesForIntent).toHaveBeenCalledWith("opencode");
    });

    it("scopes the pane-ready mark to the targeted workspace for existing_workspace drafts", () => {
      const store = useChatDraftStore.getState();
      const draft = store.getOrCreateProjectDraft("/repo");
      store.updateDraftTarget(draft.draftId, {
        kind: "existing_workspace",
        workspaceId: "ws-1",
      });
      store.setActiveDraft(draft.draftId);
      renderSurface();
      expect(markPaneReady).toHaveBeenCalledWith("agent-chat", {
        target: "ws-1",
      });
    });

    it("renders the home-landing wrapper + composer when a draft is active", () => {
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { container, getByRole } = renderSurface();
      expect(getByRole("heading", { name: "What should we work on?" })).toBeInTheDocument();
      expect(container.querySelector("textarea")).not.toBeNull();
    });

    it("renders a pane-header band above the chat-home so the draft is not missing chrome", () => {
      // Regression guard for the "Image 53" bug: a freshly opened
      // project landed on the draft chat-home with no pane header
      // at all, while Images 54/55 showed an "Agent Chat" band.
      // The draft surface borrows that silhouette (h-7, bottom
      // border) so the two views match.
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { getByTestId } = renderSurface();
      const header = getByTestId("draft-surface-header");
      expect(header).toBeInTheDocument();
      expect(header.textContent).toContain("Agent Chat");
      // The band is the shared primitive's in-flow variant — same height
      // and same rule as the materialized pane's header, which is the
      // whole point of borrowing the silhouette.
      expect(header).toHaveAttribute("data-slot", "panel-header");
      expect(header).toHaveAttribute("data-variant", "inline");
    });

    it("suppresses the header band in GUI chrome (Agent Chat Beta ON) — the titlebar draft pill covers it", async () => {
      const { useFeatureFlags } = await import("@/stores/feature-flags");
      useFeatureFlags.setState({ enableAgentChat: true });
      try {
        const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
        useChatDraftStore.getState().setActiveDraft(draft.draftId);
        const { queryByTestId, getByRole } = renderSurface();
        expect(queryByTestId("draft-surface-header")).toBeNull();
        // The landing itself still renders.
        expect(getByRole("heading", { name: "What should we work on?" })).toBeInTheDocument();
      } finally {
        useFeatureFlags.setState({ enableAgentChat: false });
      }
    });

    it("the header band sits ABOVE the home landing in DOM order", () => {
      // Visual hierarchy: the header is the first child of the
      // surface root; the chat-home wrapper comes after. If these
      // are flipped the header would render under the centered
      // headline.
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { container } = renderSurface();
      const root = container.firstElementChild as HTMLElement;
      const header = root.querySelector('[data-testid="draft-surface-header"]');
      const headline = root.querySelector("h1");
      expect(header).not.toBeNull();
      expect(headline).not.toBeNull();
      expect(header!.compareDocumentPosition(headline!)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    });

    it("seeds the composer textarea with the draft's inputDraft", () => {
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().updateDraftInput(draft.draftId, "typed so far");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { container } = renderSurface();
      const ta = container.querySelector("textarea") as HTMLTextAreaElement;
      expect(ta.value).toBe("typed so far");
    });

    // Step 8 Stage 2.1 — regression for the bug where DraftChatSurface
    // forgot to forward `stagedAttachments` / `onAttachFile` to its
    // Composer. Symptom was: typing `@filename` and picking a row
    // closed the popup but no chip appeared. Stage 2.1 moved file
    // chips INSIDE the textarea (mirror overlay), so the regression
    // assertion now checks the inline token rendering rather than
    // the (now image-only) strip above the textarea. If the surface
    // ever drops the prop again, this test catches it.
    it("renders the inline mirror chip when a file token is in the draft and matches a staged attachment", () => {
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      // Seed the textarea text with a `@<basename>` token AND stage
      // the matching attachment on the pre-minted threadId — same key
      // the surface uses internally.
      useChatDraftStore
        .getState()
        .updateDraftInput(draft.draftId, "look at @Composer.tsx please");
      useAgentChatStore.getState().addStagedAttachment(draft.threadId, {
        id: "att-regression-1",
        kind: "file",
        ref: "/repo/src/components/chat/Composer.tsx",
        metadata: { label: "Composer.tsx", lineCount: 421 },
      });
      const { getByTestId } = renderSurface();
      const chip = getByTestId("composer-attachment-token-Composer.tsx");
      expect(chip).toBeInTheDocument();
      expect(chip.textContent).toBe("@Composer.tsx");
      expect(chip).toHaveAttribute("data-tint", "neutral");
    });

    it("retains the bounded preview state when a draft attaches a file", async () => {
      vi.mocked(listProjectFiles).mockResolvedValueOnce([{
        path: "src/huge.ts",
        absolute_path: "/projects/foo/src/huge.ts",
        score: 0,
      }]);
      vi.mocked(readFileForAttachment).mockResolvedValueOnce({
        absolutePath: "/projects/foo/src/huge.ts",
        relativePath: "src/huge.ts",
        lineCount: 240,
        lineCountLowerBound: true,
        bytes: 10_000_000,
        language: "ts",
        isText: true,
        content: "preview",
        truncated: true,
        outline: [],
      });
      const draftStore = useChatDraftStore.getState();
      const draft = draftStore.getOrCreateHomeDraft();
      draftStore.updateDraftTarget(draft.draftId, {
        kind: "project",
        projectPath: "/projects/foo",
      });
      draftStore.setActiveDraft(draft.draftId);
      const { getByTestId, findByText } = renderSurface();
      fireEvent.click(getByTestId("composer-attach-button"));
      fireEvent.click(getByTestId("slash-item-attach:file"));
      fireEvent.click(await findByText("src/huge.ts"));
      await vi.waitFor(() => {
        const attachment = useAgentChatStore.getState().threads[draft.threadId]
          ?.stagedAttachments[0];
        expect(attachment?.metadata).toMatchObject({
          lineCount: 240,
          lineCountLowerBound: true,
          isTruncated: true,
        });
      });
    });

    it("the inline mirror chip vanishes when the file token is removed from the draft text", () => {
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      useAgentChatStore.getState().addStagedAttachment(draft.threadId, {
        id: "att-regression-2",
        kind: "file",
        ref: "/repo/src/lib/utils.ts",
        metadata: { label: "utils.ts" },
      });
      // Empty draft means no `@utils.ts` token → no inline chip even
      // though the slice still has the attachment.
      const { queryByTestId } = renderSurface();
      expect(
        queryByTestId("composer-attachment-token-utils.ts"),
      ).toBeNull();
    });

    it("surfaces the draft's lastSendError in the composer banner", () => {
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().markSendFailed(draft.draftId, "boom");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { getByRole } = renderSurface();
      const alert = getByRole("alert");
      expect(alert.textContent).toContain("boom");
    });

    it("renders the ThreadScopeRow stub below the composer for home drafts, with no project", () => {
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { getByTestId } = renderSurface();
      const stub = getByTestId("thread-scope-row-stub");
      expect(stub.dataset.projectPath).toBe("");
    });

    it("home draft seeds its target to the active sidebar workspace (so send reuses it instead of spawning a duplicate worktree)", async () => {
      // Reproduces the exact screenshot bug AND the follow-up bug:
      // the picker needs to show the project, AND the draft must
      // submit into the existing workspace — seeding to `project`
      // would make send spawn a fresh worktree, doubling the
      // workspace.
      const appStateStub = {
        schema_version: 1,
        active_workspace_id: "ws-whatsapp",
        workspaces: [
          {
            workspace_id: "ws-whatsapp",
            title: "whatsapp-intake-bot",
            workspace_type: "standard",
            cwd: "/projects/whatsapp-intake-bot",
            git_branch: "main",
            git_ahead: 0,
            git_behind: 0,
            git_additions: 0,
            git_deletions: 0,
            git_changed_files: 0,
            notification_count: 0,
            notifications_muted: false,
            latest_agent_state: null,
            worktree_path: null,
            project_root: "/projects/whatsapp-intake-bot",
            pr_number: null,
            pr_state: null,
            pr_url: null,
            linked_issue: null,
            tabs: [],
            active_tab_id: "",
            active_surface_id: "",
            surfaces: [],
          },
        ],
      } as unknown as Parameters<typeof useAppStore.setState>[0];
      useAppStore.setState({ appState: appStateStub as never });

      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { findByTestId } = renderSurface();
      // Seeding effect reads the hydrated appHomeDir from useAppStore
      // (set via resetStores) and flips target home → existing_workspace
      // on the first effect pass. The ThreadScopeRow stub now reports
      // the resolved project path instead of no project.
      const stub = await findByTestId("thread-scope-row-stub");
      expect(stub.dataset.projectPath).toBe("/projects/whatsapp-intake-bot");
      // Store is persistently flipped to existing_workspace so the
      // send path reuses the active workspace rather than creating a
      // new one.
      const after = useChatDraftStore.getState().draftsById[draft.draftId];
      expect(after?.target).toEqual({
        kind: "existing_workspace",
        workspaceId: "ws-whatsapp",
      });
    });

    it("home draft does NOT seed when the active workspace is home-rooted (no real project)", async () => {
      // Active workspace's project_root IS the home directory — this
      // is the "bare Home landing" case, not a real project context.
      // getHomeDir is mocked to "/home/user" at the top of the file.
      const appStateStub = {
        schema_version: 1,
        active_workspace_id: "ws-home",
        workspaces: [
          {
            workspace_id: "ws-home",
            title: "home",
            workspace_type: "standard",
            cwd: "/home/user",
            git_branch: "",
            git_ahead: 0,
            git_behind: 0,
            git_additions: 0,
            git_deletions: 0,
            git_changed_files: 0,
            notification_count: 0,
            notifications_muted: false,
            latest_agent_state: null,
            worktree_path: null,
            project_root: "/home/user",
            pr_number: null,
            pr_state: null,
            pr_url: null,
            linked_issue: null,
            tabs: [],
            active_tab_id: "",
            active_surface_id: "",
            surfaces: [],
          },
        ],
      } as unknown as Parameters<typeof useAppStore.setState>[0];
      useAppStore.setState({ appState: appStateStub as never });

      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { findByTestId } = renderSurface();
      // Stub stays without a project — the draft remains home.
      const stub = await findByTestId("thread-scope-row-stub");
      expect(stub.dataset.projectPath).toBe("");
      const after = useChatDraftStore.getState().draftsById[draft.draftId];
      expect(after?.target).toEqual({ kind: "home" });
    });

    it("renders the ThreadScopeRow stub scoped to the project path for project-target drafts", () => {
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { getByTestId } = renderSurface();
      const stub = getByTestId("thread-scope-row-stub");
      expect(stub.dataset.projectPath).toBe("/projects/foo");
      // checkoutMode / baseBranch default from `makeDraft` — the row
      // reads them straight off the draft, no local component state.
      expect(stub.dataset.checkoutMode).toBe("worktree");
      expect(stub.dataset.baseBranch).toBe("");
    });

    it("renders the ThreadScopeRow stub scoped to the project path for existing_workspace drafts", () => {
      // Seed app-state so the surface can resolve the workspace's project_root.
      const appStateStub = {
        schema_version: 1,
        active_workspace_id: "ws-foo-feat",
        workspaces: [
          {
            workspace_id: "ws-foo-feat",
            title: "feat",
            workspace_type: "standard",
            cwd: "/projects/foo-feat",
            git_branch: "feat/x",
            git_ahead: 0,
            git_behind: 0,
            git_additions: 0,
            git_deletions: 0,
            git_changed_files: 0,
            notification_count: 0,
            notifications_muted: false,
            latest_agent_state: null,
            worktree_path: null,
            project_root: "/projects/foo",
            pr_number: null,
            pr_state: null,
            pr_url: null,
            linked_issue: null,
            tabs: [],
            active_tab_id: "",
            active_surface_id: "",
            surfaces: [],
          },
        ],
      } as unknown as Parameters<typeof useAppStore.setState>[0];
      useAppStore.setState({
        appState: appStateStub as never,
      });
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore
        .getState()
        .updateDraftTarget(draft.draftId, {
          kind: "existing_workspace",
          workspaceId: "ws-foo-feat",
        });
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { getByTestId } = renderSurface();
      const stub = getByTestId("thread-scope-row-stub");
      // Scoped to the workspace's project_root, NOT its cwd.
      expect(stub.dataset.projectPath).toBe("/projects/foo");
    });
  });

  describe("composer round-trip", () => {
    it("typing in the textarea updates the draft's inputDraft", () => {
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { container } = renderSurface();
      const ta = container.querySelector("textarea") as HTMLTextAreaElement;
      fireEvent.change(ta, { target: { value: "hello there" } });
      const next = useChatDraftStore.getState().draftsById[draft.draftId];
      expect(next.inputDraft).toBe("hello there");
    });
  });

  describe("submit flow (§7 + §9)", () => {
    // Most submit tests use project drafts because the project path
    // resolves synchronously (no `getHomeDir()` round-trip). One
    // dedicated home-target test at the bottom covers the async home
    // cwd resolution.
    function seedProjectDraft(input = "hello") {
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().updateDraftInput(draft.draftId, input);
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      return draft;
    }

    it.each(["keyboard", "button"])("opens a focused empty draft immediately on background send by %s", async (gesture) => {
      let finish!: (result: Awaited<ReturnType<typeof materializeAndSend>>) => void;
      vi.mocked(materializeAndSend).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      const draft = seedProjectDraft();
      const { container, getByRole } = renderSurface();
      if (gesture === "keyboard") fireEvent.keyDown(container.querySelector("textarea")!, { key: "Enter", ctrlKey: true });
      else fireEvent.click(getByRole("button", { name: "Send" }), { ctrlKey: true });

      const store = useChatDraftStore.getState();
      const nextId = store.activeDraftId!;
      expect(nextId).not.toBe(draft.draftId);
      expect(store.draftsById[nextId]).toMatchObject({ target: { kind: "home" }, lockedToHome: true, inputDraft: "" });
      expect(store.draftsById[draft.draftId].promoting).toBe(true);
      const nextTextarea = container.querySelector("textarea")!;
      expect(document.activeElement).toBe(nextTextarea);
      fireEvent.change(nextTextarea, { target: { value: "next task" } });
      await vi.waitFor(() => expect(materializeAndSend).toHaveBeenCalledOnce());
      expect(vi.mocked(materializeAndSend).mock.calls[0][10]).toEqual({ background: true });
      await act(async () => finish({ success: true, workspaceId: "ws-project", paneId: "pane-new", threadId: draft.threadId }));
      expect(useChatDraftStore.getState().activeDraftId).toBe(nextId);
      expect(nextTextarea).toHaveValue("next task");
      expect(document.activeElement).toBe(nextTextarea);
    });

    it("holds a send to a signed-out agent without creating anything", async () => {
      const signedOut = {
        provider: "claude" as const,
        status: "error" as const,
        installed: true,
        message: "Claude Code isn't signed in.",
        version: "2.1.0",
        login_command: "claude auth login",
      };
      vi.mocked(agentChatProviderHealth).mockResolvedValueOnce(signedOut);
      const draft = seedProjectDraft("fix the login page");
      const { container, findByTestId, getByRole } = renderSurface();
      fireEvent.keyDown(container.querySelector("textarea")!, { key: "Enter" });

      await vi.waitFor(() =>
        expect(container).toHaveTextContent(
          "Send failed: Claude Code isn't signed in. Press Enter to retry.",
        ),
      );
      const notice = await findByTestId("provider-status-notice");
      expect(notice).toHaveTextContent("Claude Code isn't signed in.");
      expect(materializeAndSend).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(container.querySelector("textarea")).toHaveValue("fix the login page");
      expect(useChatDraftStore.getState().draftsById[draft.draftId].promoting).toBe(false);

      // No workspace is in view, so the sign-in terminal opens in Home.
      fireEvent.click(getByRole("button", { name: "Sign in" }));
      await vi.waitFor(() =>
        expect(openProviderLoginTerminal).toHaveBeenCalledWith("ws-home", "claude"),
      );

      // The cached failure is re-probed on the next send, so signing in is
      // enough: a stale answer never blocks the retry.
      vi.mocked(agentChatProviderHealth).mockResolvedValueOnce({
        ...signedOut,
        status: "ready",
        message: null,
        login_command: null,
      });
      vi.mocked(materializeAndSend).mockResolvedValueOnce({ success: false, error: "stop here" });
      act(() => useChatDraftStore.getState().setActiveDraft(draft.draftId));
      fireEvent.keyDown(container.querySelector("textarea")!, { key: "Enter" });
      await vi.waitFor(() => expect(materializeAndSend).toHaveBeenCalledOnce());
    });

    it("materializes a draft when the forced probe of a cached signed-out report rejects", async () => {
      const signedOut = {
        provider: "claude" as const, status: "error" as const, installed: true,
        message: "Claude Code isn't signed in.", version: "2.1.0", login_command: "claude auth login",
      };
      const draft = seedProjectDraft("try after signing in");
      const { container } = renderSurface();
      // Seed after mount so a recovery poll cannot consume the failed probe
      // intended for this submit's readiness gate.
      act(() => useProviderHealth.setState((state) => ({ slots: {
        ...state.slots, claude: { ...emptyHealthSlot(), report: signedOut, fetchedAt: Date.now() },
      } })));
      vi.mocked(agentChatProviderHealth).mockRejectedValueOnce(new Error("IPC down"));
      vi.mocked(materializeAndSend).mockImplementationOnce(() => new Promise(() => {}));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        fireEvent.keyDown(container.querySelector("textarea")!, { key: "Enter" });
        await vi.waitFor(() => expect(materializeAndSend).toHaveBeenCalledOnce());
        expect(vi.mocked(materializeAndSend).mock.calls[0][0].draftId).toBe(draft.draftId);
        expect(vi.mocked(materializeAndSend).mock.calls[0][1]).toBe("try after signing in");
        expect(useProviderHealth.getState().slots.claude.report).toEqual(signedOut);
      } finally {
        warn.mockRestore();
      }
    });

    it("consumes background focus before a later visit to the same draft", () => {
      vi.mocked(materializeAndSend).mockImplementationOnce(() => new Promise(() => {}));
      const draft = seedProjectDraft();
      const { container } = renderSurface();
      fireEvent.keyDown(container.querySelector("textarea")!, { key: "Enter", ctrlKey: true });
      const nextId = useChatDraftStore.getState().activeDraftId!;
      expect(document.activeElement).toBe(container.querySelector("textarea"));

      act(() => useChatDraftStore.getState().setActiveDraft(draft.draftId));
      const outside = document.createElement("button");
      document.body.appendChild(outside);
      outside.focus();
      act(() => useChatDraftStore.getState().setActiveDraft(nextId));

      expect(container.querySelector("textarea")).toHaveValue("");
      expect(document.activeElement).toBe(outside);
      outside.remove();
    });

    it("focuses the composer when New agent asks for the draft already on screen", () => {
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { container } = renderSurface();
      const textarea = container.querySelector("textarea")!;
      expect(document.activeElement).not.toBe(textarea);

      act(() => useDraftComposerFocusStore.getState().requestFocus(draft.draftId));
      expect(document.activeElement).toBe(textarea);
      // Consumed: a later visit must not steal focus again.
      expect(useDraftComposerFocusStore.getState().request).toBeNull();
    });

    it("pulses the composer card once when New agent lands on the draft on screen", () => {
      const animate = vi.fn();
      const original = HTMLElement.prototype.animate;
      HTMLElement.prototype.animate = animate as unknown as typeof original;
      try {
        const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
        useChatDraftStore.getState().setActiveDraft(draft.draftId);
        const { container } = renderSurface();
        expect(animate).not.toHaveBeenCalled();

        act(() => useDraftComposerFocusStore.getState().requestFocus(draft.draftId));
        expect(animate).toHaveBeenCalledTimes(1);
        expect(animate.mock.instances[0]).toBe(
          container.querySelector('[data-testid="composer-wrapper"]'),
        );
        expect(animate.mock.calls[0][1]).toMatchObject({ duration: 300 });
      } finally {
        HTMLElement.prototype.animate = original;
      }
    });

    it("points the home draft at a project opened from the empty home", async () => {
      openProjectMock.mockResolvedValueOnce({ success: true, path: "/work/api", name: "api" });
      useAppStore.setState({ appState: { workspaces: [] } as unknown as AppStateSnapshot });
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { getByRole } = renderSurface();
      fireEvent.click(getByRole("button", { name: /Open folder/ }));
      await vi.waitFor(() =>
        expect(useChatDraftStore.getState().draftsById[draft.draftId]?.target).toEqual({
          kind: "project",
          projectPath: "/work/api",
        }),
      );
    });

    it("leaves a focus request for another draft alone", () => {
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { container } = renderSurface();
      act(() => useDraftComposerFocusStore.getState().requestFocus("other-draft"));
      expect(document.activeElement).not.toBe(container.querySelector("textarea"));
      expect(useDraftComposerFocusStore.getState().request?.draftId).toBe("other-draft");
      act(() => useDraftComposerFocusStore.getState().clear());
    });

    it("keeps a failed background prompt recoverable without interrupting the next draft", async () => {
      vi.mocked(materializeAndSend).mockResolvedValueOnce({ success: false, error: "workspace lock" });
      const draft = seedProjectDraft();
      const { container } = renderSurface();
      fireEvent.keyDown(container.querySelector("textarea")!, { key: "Enter", ctrlKey: true });
      const nextId = useChatDraftStore.getState().activeDraftId;
      fireEvent.change(container.querySelector("textarea")!, { target: { value: "keep typing" } });
      await vi.waitFor(() => expect(toast.error).toHaveBeenCalled());
      expect(useChatDraftStore.getState().activeDraftId).toBe(nextId);
      expect(useChatDraftStore.getState().draftsById[draft.draftId]).toMatchObject({ inputDraft: "hello", promoting: false });
      expect(container.querySelector("textarea")).toHaveValue("keep typing");
      const calls = vi.mocked(toast.error).mock.calls;
      const options = calls[calls.length - 1][1]!;
      expect(options.action).toMatchObject({ label: "Review draft" });
      act(() => (options.action as import("sonner").Action).onClick({} as never));
      expect(useChatDraftStore.getState().activeDraftId).toBe(draft.draftId);
      expect(container.querySelector("textarea")).toHaveValue("hello");
    });

    it("releases a background draft's in-flight state when attachment preflight fails", async () => {
      const draft = seedProjectDraft();
      const chat = useAgentChatStore.getState();
      chat.ensureThread(draft.threadId);
      chat.addStagedAttachment(draft.threadId, {
        id: "failed-image", kind: "image", ref: "image.png", resolvedContent: "",
        metadata: { label: "image.png", error: "Upload failed" },
        resolvedImage: { mime: "image/png", bytes: new Uint8Array([1, 2, 3]) },
      });
      const { container } = renderSurface();
      fireEvent.keyDown(container.querySelector("textarea")!, { key: "Enter", ctrlKey: true });
      const nextId = useChatDraftStore.getState().activeDraftId;
      await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(
        "An attached image failed to upload — remove it and try again.", expect.anything(),
      ));
      expect(materializeAndSend).not.toHaveBeenCalled();
      expect(useChatDraftStore.getState().draftsById[draft.draftId]).toMatchObject({
        inputDraft: "hello", promoting: false, lastSendError: expect.any(String),
      });
      expect(useChatDraftStore.getState().activeDraftId).toBe(nextId);
      expect(useAgentChatStore.getState().threads[draft.threadId].stagedAttachments).toHaveLength(1);
    });

    it("calls materializeAndSend with the draft + trimmed text + project path cwd", async () => {
      vi.mocked(materializeAndSend).mockResolvedValueOnce({
        success: true,
        workspaceId: "ws-project",
        paneId: "pane-new",
        threadId: "tid-p",
      });
      const draft = seedProjectDraft();
      const { container } = renderSurface();
      const ta = container.querySelector("textarea") as HTMLTextAreaElement;
      fireEvent.keyDown(ta, { key: "Enter" });
      await vi.waitFor(() => {
        expect(materializeAndSend).toHaveBeenCalled();
      });
      const [passedDraft, text, cwd] = vi.mocked(materializeAndSend).mock
        .calls[0];
      expect(passedDraft.draftId).toBe(draft.draftId);
      expect(text).toBe("hello");
      expect(cwd).toBe("/projects/foo");
    });

    it("refreshes an in-flight session handoff before the first provider turn", async () => {
      useAppStore.setState({
        appState: {
          active_workspace_id: "ws-existing",
          workspaces: [
            {
              workspace_id: "ws-existing",
              cwd: "/projects/foo",
              project_root: "/projects/foo",
            },
          ],
        } as never,
      });
      vi.mocked(agentChatGetSessionContext).mockResolvedValue({
        thread_id: "source-thread-abc123",
        workspace_id: "ws-existing",
        cwd: "/projects/foo",
        provider: "codex",
        title: "Authentication follow-up",
        last_active_at: "2026-08-14T09:00:00Z",
        content: "User:\nHarden authentication.\n\nAssistant:\nRotation is implemented.",
        message_count: 8,
        included_message_count: 8,
        truncated: false,
        handoff_kind: "summary",
        summary_cached: false,
        summary_error: null,
        summarizer_provider: "codex",
        summarizer_model: "gpt-5.6-luna",
        summarizer_effort: "low",
        revision_message_id: 44,
        full_history_available: true,
      });
      vi.mocked(materializeAndSend).mockResolvedValueOnce({
        success: true,
        workspaceId: "ws-existing",
        paneId: "pane-new",
        threadId: "tid-p",
      });

      const draft = seedProjectDraft(
        "@session:authentication-abc123 continue the work",
      );
      useChatDraftStore.getState().updateDraftTarget(draft.draftId, {
        kind: "existing_workspace",
        workspaceId: "ws-existing",
      });
      useAgentChatStore.getState().addStagedAttachment(draft.threadId, {
        id: "session-att-1",
        kind: "session",
        ref: "source-thread-abc123",
        metadata: {
          label: "Authentication follow-up",
          mentionToken: "authentication-abc123",
          sourceProvider: "codex",
          isLoading: true,
        },
      });

      const { container } = renderSurface();
      fireEvent.keyDown(container.querySelector("textarea")!, { key: "Enter" });

      await vi.waitFor(() => {
        expect(agentChatGetSessionContext).toHaveBeenCalledWith(
          "ws-existing",
          "source-thread-abc123",
          null,
        );
        expect(materializeAndSend).toHaveBeenCalled();
      });
      const attachmentBlock = vi.mocked(materializeAndSend).mock.calls[0][5];
      expect(attachmentBlock).toContain(
        "## Conversation handoff: Authentication follow-up",
      );
      expect(attachmentBlock).toContain("Rotation is implemented.");
      expect(attachmentBlock).toContain(
        "current user request and current workspace are authoritative",
      );
    });

    it("drops staged session handoffs when the draft is retargeted", async () => {
      useAppStore.setState({
        appState: {
          active_workspace_id: "ws-a",
          workspaces: [
            {
              workspace_id: "ws-a",
              cwd: "/projects/foo",
              project_root: "/projects/foo",
            },
            {
              workspace_id: "ws-b",
              cwd: "/projects/bar",
              project_root: "/projects/bar",
            },
          ],
        } as never,
      });
      const draft = seedProjectDraft(
        "@session:authentication-abc123 continue the work",
      );
      useChatDraftStore.getState().updateDraftTarget(draft.draftId, {
        kind: "existing_workspace",
        workspaceId: "ws-a",
      });
      useAgentChatStore.getState().addStagedAttachment(draft.threadId, {
        id: "session-att-1",
        kind: "session",
        ref: "source-thread-abc123",
        metadata: {
          label: "Authentication follow-up",
          mentionToken: "authentication-abc123",
          sourceProvider: "codex",
          isLoading: false,
        },
        resolvedContent: "User:\nHarden authentication.",
      });

      renderSurface();
      act(() => {
        useChatDraftStore.getState().updateDraftTarget(draft.draftId, {
          kind: "existing_workspace",
          workspaceId: "ws-b",
        });
      });

      await vi.waitFor(() => {
        expect(
          useAgentChatStore.getState().threads[draft.threadId]
            ?.stagedAttachments ?? [],
        ).toHaveLength(0);
      });
      expect(toast.warning).toHaveBeenCalled();
    });

    it("on success, setActiveDraft(null) is called and clearDraft is scheduled after 5s", async () => {
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      vi.mocked(materializeAndSend).mockResolvedValueOnce({
        success: true,
        workspaceId: "ws-project",
        paneId: "pane-new",
        threadId: "tid-p",
      });
      const draft = seedProjectDraft();
      const { container } = renderSurface();

      const ta = container.querySelector("textarea") as HTMLTextAreaElement;
      fireEvent.keyDown(ta, { key: "Enter" });

      await vi.waitFor(() => {
        expect(useChatDraftStore.getState().activeDraftId).toBeNull();
      });
      // The draft entry is still present — the 5s grace is the
      // sweeper. We verify the setTimeout was scheduled with the
      // expected delay and then run its callback directly so we do
      // not have to actually sleep in the test.
      expect(
        useChatDraftStore.getState().draftsById[draft.draftId],
      ).toBeDefined();
      const scheduled = setTimeoutSpy.mock.calls.find(
        ([, delay]) => delay === 5000,
      );
      expect(scheduled).toBeDefined();
      const [callback] = scheduled!;
      (callback as () => void)();
      expect(
        useChatDraftStore.getState().draftsById[draft.draftId],
      ).toBeUndefined();

      setTimeoutSpy.mockRestore();
    });

    it("on failure, setActiveDraft is NOT cleared and an error toast fires", async () => {
      vi.mocked(materializeAndSend).mockResolvedValueOnce({
        success: false,
        error: "workspace lock",
      });
      const draft = seedProjectDraft();
      const { container } = renderSurface();

      const ta = container.querySelector("textarea") as HTMLTextAreaElement;
      fireEvent.keyDown(ta, { key: "Enter" });

      await vi.waitFor(() => {
        expect(toast.error).toHaveBeenCalled();
      });
      expect(useChatDraftStore.getState().activeDraftId).toBe(draft.draftId);
    });

    it("does not call materializeAndSend when the input is empty or whitespace", async () => {
      seedProjectDraft("   ");
      const { container } = renderSurface();
      const ta = container.querySelector("textarea") as HTMLTextAreaElement;
      fireEvent.keyDown(ta, { key: "Enter" });
      // Allow a generous tick for the flow to have fired if it were
      // going to.
      await new Promise((r) => setTimeout(r, 20));
      expect(materializeAndSend).not.toHaveBeenCalled();
    });

    it("resolves home cwd via useAppStore.homeDir for home-target drafts (no active project workspace)", async () => {
      // Home draft with no active sidebar workspace → stays as "home"
      // target, materialize gets the hydrated homeDir as cwd.
      vi.mocked(materializeAndSend).mockResolvedValueOnce({
        success: true,
        workspaceId: "ws-home",
        paneId: "pane-new",
        threadId: "tid-h",
      });
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().updateDraftInput(draft.draftId, "hello");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { container } = renderSurface();
      const ta = container.querySelector("textarea") as HTMLTextAreaElement;
      fireEvent.keyDown(ta, { key: "Enter" });
      await vi.waitFor(() => {
        expect(materializeAndSend).toHaveBeenCalled();
      });
      const [, , cwd] = vi.mocked(materializeAndSend).mock.calls[0];
      expect(cwd).toBe("/home/user");
    });

    it("the mid-materialise composer keeps the shared column rails (no extra inset)", async () => {
      // Regression guard: the pending view used to wrap the composer in
      // its own `max-w-[760px] px-7` box, so the composer's own rails
      // resolved INSIDE it — the card shrank to 672px for the seconds
      // the workspace was being created, then snapped back to 760px
      // when the real pane took over. The wrapper may only add vertical
      // spacing; the rails belong to the composer (see chat-column.ts).
      vi.mocked(materializeAndSend).mockImplementation(
        () => new Promise(() => {}),
      );
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().updateDraftInput(draft.draftId, "hello");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { container, getByRole } = renderSurface();
      const ta = container.querySelector("textarea") as HTMLTextAreaElement;
      fireEvent.keyDown(ta, { key: "Enter" });
      // The pending view is up (status line) and the composer is still
      // mounted below it.
      await vi.waitFor(() => {
        expect(getByRole("status", { name: "Starting the agent" })).toBeTruthy();
      });

      const card = container.querySelector(
        '[data-testid="composer-wrapper"]',
      ) as HTMLElement;
      const inner = card.parentElement as HTMLElement;
      const outer = inner.parentElement as HTMLElement;
      expect(inner.className).toContain("max-w-[47.5rem]");
      expect(outer.className).toContain("px-4");

      // Nothing between the composer's own rails and the surface root
      // may constrain width or add a horizontal gutter — except the inset
      // that mirrors the live pane's frame, which the pane has too.
      for (
        let node = outer.parentElement;
        node && node !== container;
        node = node.parentElement
      ) {
        expect(
          columnNarrowingClasses(node.className).filter(
            (cls) => !PANE_FRAME_INSET.has(cls),
          ),
          `ancestor <${node.tagName.toLowerCase()} class="${node.className}"> narrows the composer column`,
        ).toEqual([]);
      }
    });

    it("docks the sent composer the way the live pane rests it", async () => {
      // The pane mounts the composer as its one box with no scope row
      // under it, inside a 2px frame (pane container padding + pane
      // border). The pending view matches all of it, so the hand-off to the
      // pane moves the composer 0px.
      vi.mocked(materializeAndSend).mockImplementation(
        () => new Promise(() => {}),
      );
      seedProjectDraft();
      const { container, getByRole, queryByTestId, getByTestId } = renderSurface();
      expect(getByTestId("thread-scope-row-stub")).toBeTruthy();
      const ta = container.querySelector("textarea") as HTMLTextAreaElement;
      ta.focus();
      fireEvent.keyDown(ta, { key: "Enter" });

      const status = await vi.waitFor(() =>
        getByRole("status", { name: "Starting the agent" }),
      );
      expect(queryByTestId("thread-scope-row-stub")).toBeNull();
      expect(getByTestId("composer-wrapper")).toContainElement(
        getByTestId("composer-controls-row"),
      );
      expect(queryByTestId("composer-chin")).toBeNull();
      const frame = status.closest(".flex.h-full.w-full.flex-col") as HTMLElement;
      expect(frame.className).toContain("p-0.5");
    });

    it("keeps the textarea focused when the first send docks the composer", async () => {
      vi.mocked(materializeAndSend).mockImplementation(
        () => new Promise(() => {}),
      );
      seedProjectDraft();
      const { container, getByRole } = renderSurface();
      const centeredTextarea = container.querySelector(
        "textarea",
      ) as HTMLTextAreaElement;
      centeredTextarea.focus();

      fireEvent.keyDown(centeredTextarea, { key: "Enter" });

      await vi.waitFor(() => {
        expect(getByRole("status", { name: "Starting the agent" })).toBeTruthy();
      });
      const dockedTextarea = container.querySelector(
        "textarea",
      ) as HTMLTextAreaElement;
      expect(dockedTextarea).not.toBe(centeredTextarea);
      expect(document.activeElement).toBe(dockedTextarea);
    });
  });

  describe("config handlers", () => {
    it("heals a stale Grok Plan draft mode to default", async () => {
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().updateDraftConfig(draft.draftId, {
        provider: "grok",
        mode: "plan",
      });
      useChatDraftStore.getState().setActiveDraft(draft.draftId);

      const { queryByRole } = renderSurface();

      expect(queryByRole("status", { name: "Plan mode active" })).toBeNull();
      await vi.waitFor(() => {
        expect(useChatDraftStore.getState().draftsById[draft.draftId]?.mode).toBe("default");
      });
    });

    it("keeps Ask selected and describes approval-only enforcement on a Grok draft", () => {
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().updateDraftConfig(draft.draftId, {
        provider: "grok",
        mode: "ask",
      });
      useChatDraftStore.getState().setActiveDraft(draft.draftId);

      const { getByRole } = renderSurface();

      expect(getByRole("status", { name: "Ask mode active" })).toHaveAccessibleDescription(
        /can run some tools without asking/i,
      );
      expect(useChatDraftStore.getState().draftsById[draft.draftId]?.mode).toBe("ask");
    });

    it("provider change resets model/effort/contextWindow/permissionMode", () => {
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().updateDraftConfig(draft.draftId, {
        model: "claude-opus-4-7",
        effort: "high",
        contextWindow: "1m",
        permissionMode: "plan",
      });
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      renderSurface();

      // Mirror the atomic provider+model patch dispatched by the composer.
      useChatDraftStore.getState().updateDraftConfig(draft.draftId, {
        provider: "codex",
        model: null,
        permissionMode: null,
        effort: null,
        contextWindow: null,
      });
      const next = useChatDraftStore.getState().draftsById[draft.draftId];
      expect(next.provider).toBe("codex");
      expect(next.model).toBeNull();
      expect(next.effort).toBeNull();
      expect(next.contextWindow).toBeNull();
    });
  });

  describe("Stage D — ThreadScopeRow dispatch (Thread Scope redesign)", () => {
    function seedAppStateWithFooFeat() {
      useAppStore.setState({
        appState: {
          schema_version: 1,
          active_workspace_id: "ws-foo-feat",
          workspaces: [
            {
              workspace_id: "ws-foo-feat",
              title: "feat",
              workspace_type: "standard",
              cwd: "/projects/foo-feat-x",
              git_branch: "feat/x",
              git_ahead: 0,
              git_behind: 0,
              git_additions: 0,
              git_deletions: 0,
              git_changed_files: 0,
              notification_count: 0,
              notifications_muted: false,
              latest_agent_state: null,
              worktree_path: null,
              project_root: "/projects/foo",
              pr_number: null,
              pr_state: null,
              pr_url: null,
              linked_issue: null,
              tabs: [],
              active_tab_id: "",
              active_surface_id: "",
              surfaces: [],
            },
          ],
        } as never,
      });
    }

    it("project draft → the headline picker's onChangeTarget with existing_workspace updates the draft target", () => {
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      renderSurface();
      expect(lastProjectScopePopoverProps.current).not.toBeNull();
      act(() =>
        lastProjectScopePopoverProps.current!.onChangeTarget({
          kind: "existing_workspace",
          workspaceId: "ws-foo-feat",
        }),
      );
      const next = useChatDraftStore.getState().draftsById[draft.draftId];
      expect(next.target).toEqual({
        kind: "existing_workspace",
        workspaceId: "ws-foo-feat",
      });
    });

    it("onChangeCheckoutMode('current') overrides the default worktree mode", () => {
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      renderSurface();
      expect(lastThreadScopeRowProps.current!.checkoutMode).toBe("worktree");
      lastThreadScopeRowProps.current!.onChangeCheckoutMode("current");
      const next = useChatDraftStore.getState().draftsById[draft.draftId];
      expect(next.checkoutMode).toBe("current");
    });

    it("onChangeWorktreeName / onChangeBaseBranch persist onto the draft", () => {
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      renderSurface();
      lastThreadScopeRowProps.current!.onChangeWorktreeName("my-feature");
      lastThreadScopeRowProps.current!.onChangeBaseBranch("develop");
      const next = useChatDraftStore.getState().draftsById[draft.draftId];
      expect(next.worktreeName).toBe("my-feature");
      expect(next.baseBranch).toBe("develop");
    });

    it("existing_workspace draft → ThreadScopeRow scope uses the targeted workspace's project_root, NOT its cwd", () => {
      // Seed a workspace whose cwd differs from its project_root, so a
      // bug that uses cwd by mistake would fail this assertion.
      seedAppStateWithFooFeat();
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore
        .getState()
        .updateDraftTarget(draft.draftId, {
          kind: "existing_workspace",
          workspaceId: "ws-foo-feat",
        });
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      renderSurface();
      expect(lastThreadScopeRowProps.current).not.toBeNull();
      // Scoped to the workspace's project_root — /projects/foo, not
      // /projects/foo-feat-x (the cwd).
      expect(lastThreadScopeRowProps.current!.projectPath).toBe(
        "/projects/foo",
      );
    });

    it("existing_workspace draft whose target workspace is not in app-state still renders the row with projectPath=null", () => {
      // No workspace in app-state matches the draft's workspaceId →
      // existingWorkspaceProjectRoot resolves to null. Unlike the old
      // zone1Override (which hid the row entirely), ThreadScopeRow
      // always renders — it just shows the device control only,
      // internally, since `projectPath` is null.
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore
        .getState()
        .updateDraftTarget(draft.draftId, {
          kind: "existing_workspace",
          workspaceId: "ws-not-here",
        });
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      renderSurface();
      expect(lastThreadScopeRowProps.current).not.toBeNull();
      expect(lastThreadScopeRowProps.current!.projectPath).toBeNull();
    });


    it("draft.promoting disables the row", () => {
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().markPromoting(draft.draftId);
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      renderSurface();
      expect(lastThreadScopeRowProps.current!.disabled).toBe(true);
    });
  });

  describe("headline", () => {
    it("names the project, with the project picker on the name", () => {
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { container, getByRole } = renderSurface();
      expect(container.querySelector("h1")?.textContent).toBe(
        "What should we build in foo?",
      );
      expect(getByRole("button", { name: "Project: foo" })).toBeInTheDocument();
      expect(lastProjectScopePopoverProps.current).toMatchObject({
        isHome: false,
        activeProjectPath: "/projects/foo",
      });
      act(() =>
        lastProjectScopePopoverProps.current!.onChangeTarget({
          kind: "project",
          projectPath: "/projects/bar",
        }),
      );
      expect(
        useChatDraftStore.getState().draftsById[draft.draftId].target,
      ).toEqual({ kind: "project", projectPath: "/projects/bar" });
    });

    it("names an existing workspace's project and switches projects from it", () => {
      seedActiveProjectWorkspace();
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().updateDraftTarget(draft.draftId, {
        kind: "existing_workspace",
        workspaceId: "ws-active",
      });
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { container } = renderSurface();
      expect(container.querySelector("h1")?.textContent).toBe(
        "What should we build in active?",
      );
      expect(lastProjectScopePopoverProps.current).toMatchObject({
        isHome: false,
        activeProjectPath: "/projects/active",
      });
      act(() =>
        lastProjectScopePopoverProps.current!.onChangeTarget({
          kind: "project",
          projectPath: "/projects/bar",
        }),
      );
      expect(
        useChatDraftStore.getState().draftsById[draft.draftId].target,
      ).toEqual({ kind: "project", projectPath: "/projects/bar" });
    });

    it("a home draft picks its project from the 'Home' pill under the headline", () => {
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { container, getByRole, getByTestId } = renderSurface();
      expect(container.querySelector("h1")?.textContent).toBe(
        "What should we work on?",
      );
      expect(getByTestId("project-scope-popover-stub")).toContainElement(
        getByRole("button", { name: "Project: Home" }),
      );
      expect(lastProjectScopePopoverProps.current).toMatchObject({
        isHome: true,
        activeProjectPath: null,
      });
      act(() =>
        lastProjectScopePopoverProps.current!.onChangeTarget({
          kind: "project",
          projectPath: "/projects/bar",
        }),
      );
      expect(container.querySelector("h1")?.textContent).toBe(
        "What should we build in bar?",
      );
    });

    it("'or start in Home' sticks to home even with a project workspace active", () => {
      seedActiveProjectWorkspace();
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { getByRole, container } = renderSurface();
      fireEvent.click(getByRole("button", { name: "or start in Home" }));
      const next = useChatDraftStore.getState().draftsById[draft.draftId];
      expect(next.target).toEqual({ kind: "home" });
      expect(next.lockedToHome).toBe(true);
      expect(container.querySelector("h1")?.textContent).toBe(
        "What should we work on?",
      );
    });
  });

  describe("picking Home", () => {
    it("sticks even with a project workspace active in the sidebar", () => {
      seedActiveProjectWorkspace();
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      renderSurface();
      act(() =>
        lastProjectScopePopoverProps.current!.onChangeTarget({ kind: "home" }),
      );
      expect(
        useChatDraftStore.getState().draftsById[draft.draftId].target,
      ).toEqual({ kind: "home" });
    });
  });

  describe("device", () => {
    it("omits local agent readiness when a first-run draft targets another device", () => {
      seedActiveProjectWorkspace();
      const appState = useAppStore.getState().appState!;
      useAppStore.setState({ appState: { ...appState, workspaces: [], active_workspace_id: "" } });
      useFeatureFlags.setState({ enableAgentChat: true, enableLazyWorkspaceCreation: true });
      const draft = useChatDraftStore.getState().getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().updateDraftConfig(draft.draftId, { hostId: 2 });
      useChatDraftStore.getState().setActiveDraft(draft.draftId);

      const { queryByTestId } = renderSurface();
      expect(queryByTestId("agent-status-line")).toBeNull();
    });

    it("passes the draft's device to the row and persists a pick", () => {
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { getByTestId } = renderSurface();
      expect(lastThreadScopeRowProps.current!.hostId).toBeNull();
      act(() => lastThreadScopeRowProps.current!.onChangeHostId(2));
      expect(useChatDraftStore.getState().draftsById[draft.draftId].hostId).toBe(2);
      expect(getByTestId("thread-scope-row-stub").dataset.hostId).toBe("2");
    });

    it("an existing workspace shows its own device; picking another starts a new workspace for its project", () => {
      seedActiveProjectWorkspace({ host_id: 3 });
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().updateDraftTarget(draft.draftId, {
        kind: "existing_workspace",
        workspaceId: "ws-active",
      });
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      renderSurface();
      expect(lastThreadScopeRowProps.current!.hostId).toBe(3);

      act(() => lastThreadScopeRowProps.current!.onChangeHostId(2));
      const next = useChatDraftStore.getState().draftsById[draft.draftId];
      expect(next.target).toEqual({ kind: "project", projectPath: "/projects/active" });
      expect(next.hostId).toBe(2);
      expect(lastThreadScopeRowProps.current!.hostId).toBe(2);
    });

    it("a new worktree from a device workspace is created on that device", async () => {
      seedActiveProjectWorkspace({ host_id: 3, cwd: "/home/deus/work/active" });
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().updateDraftTarget(draft.draftId, {
        kind: "existing_workspace",
        workspaceId: "ws-active",
      });
      useChatDraftStore.getState().updateDraftConfig(draft.draftId, {
        checkoutMode: "worktree",
      });
      useChatDraftStore.getState().updateDraftInput(draft.draftId, "fix it");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      vi.mocked(materializeAndSend).mockImplementationOnce(() => new Promise(() => {}));
      const { container, findByText } = renderSurface();

      fireEvent.keyDown(container.querySelector("textarea")!, { key: "Enter" });
      await vi.waitFor(() => expect(materializeAndSend).toHaveBeenCalledOnce());
      const sent = vi.mocked(materializeAndSend).mock.calls[0][0];
      expect(sent.target).toEqual({ kind: "project", projectPath: "/projects/active" });
      expect(sent.hostId).toBe(3);
      expect(await findByText("Setting up on the device…")).toBeInTheDocument();
      // The stored draft keeps its target, so a retry takes the same path.
      expect(useChatDraftStore.getState().draftsById[draft.draftId].target).toEqual({
        kind: "existing_workspace",
        workspaceId: "ws-active",
      });
    });

    it.each([
      { location: "device", hostId: 3 },
      { location: "local", hostId: null },
    ])("applies local readiness only to the $location current checkout", async ({ hostId }) => {
      seedActiveProjectWorkspace({ host_id: hostId, cwd: "/home/deus/work/active" });
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().updateDraftTarget(draft.draftId, {
        kind: "existing_workspace",
        workspaceId: "ws-active",
      });
      useChatDraftStore.getState().updateDraftConfig(draft.draftId, {
        checkoutMode: "current",
      });
      useChatDraftStore.getState().updateDraftInput(draft.draftId, "fix it");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      vi.mocked(materializeAndSend).mockImplementationOnce(() => new Promise(() => {}));
      const { container } = renderSurface();
      const signedOut = {
        provider: "claude" as const,
        status: "error" as const,
        installed: true,
        message: "Claude Code isn't signed in.",
        version: "2.1.0",
        login_command: "claude auth login",
      };
      // Mount recovery must not consume the submit-time health probe.
      act(() => useProviderHealth.setState((state) => ({ slots: {
        ...state.slots,
        claude: { ...emptyHealthSlot(), report: signedOut, fetchedAt: Date.now() },
      } })));
      vi.mocked(agentChatProviderHealth).mockReset().mockResolvedValue(signedOut);

      fireEvent.keyDown(container.querySelector("textarea")!, { key: "Enter" });
      if (hostId === null) {
        await vi.waitFor(() => expect(container).toHaveTextContent(
          "Send failed: Claude Code isn't signed in. Press Enter to retry.",
        ));
        expect(agentChatProviderHealth).toHaveBeenCalledExactlyOnceWith("claude");
        expect(materializeAndSend).not.toHaveBeenCalled();
        expect(container.querySelector("textarea")).toHaveValue("fix it");
        return;
      }
      await vi.waitFor(() => expect(materializeAndSend).toHaveBeenCalledOnce());
      expect(agentChatProviderHealth).not.toHaveBeenCalled();
      const call = vi.mocked(materializeAndSend).mock.calls[0];
      expect(call[0].target).toEqual({ kind: "existing_workspace", workspaceId: "ws-active" });
      expect(call[2]).toBe("/home/deus/work/active");
      expect(call[8]).toBeNull();
    });

    it("changing the location of a device workspace draft keeps its device", () => {
      seedActiveProjectWorkspace({ host_id: 3 });
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().updateDraftTarget(draft.draftId, {
        kind: "existing_workspace",
        workspaceId: "ws-active",
      });
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      renderSurface();
      expect(lastThreadScopeRowProps.current!.hostId).toBe(3);

      act(() =>
        lastProjectScopePopoverProps.current!.onChangeTarget({
          kind: "project",
          projectPath: "/projects/bar",
        }),
      );
      expect(useChatDraftStore.getState().draftsById[draft.draftId].hostId).toBe(3);
      expect(lastThreadScopeRowProps.current!.hostId).toBe(3);
    });

    it("a home draft on a device is not re-targeted to the active local workspace", async () => {
      seedActiveProjectWorkspace();
      const draft = useChatDraftStore.getState().getOrCreateHomeDraft();
      useChatDraftStore.getState().updateDraftConfig(draft.draftId, { hostId: 2 });
      useChatDraftStore.getState().updateDraftInput(draft.draftId, "check disk");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      vi.mocked(materializeAndSend).mockImplementationOnce(() => new Promise(() => {}));
      const { container, findByText } = renderSurface();

      expect(
        useChatDraftStore.getState().draftsById[draft.draftId].target,
      ).toEqual({ kind: "home" });
      vi.mocked(agentChatProviderHealth).mockClear();
      fireEvent.keyDown(container.querySelector("textarea")!, { key: "Enter" });
      await vi.waitFor(() => expect(materializeAndSend).toHaveBeenCalledOnce());
      const sent = vi.mocked(materializeAndSend).mock.calls[0][0];
      expect(sent.target).toEqual({ kind: "home" });
      expect(sent.hostId).toBe(2);
      expect(agentChatProviderHealth).not.toHaveBeenCalled();
      // No device list loaded, so the status line falls back to a generic name.
      expect(await findByText("Setting up on the device…")).toBeInTheDocument();
    });

    it("names the device in the pending status line", async () => {
      useHostsStore.setState({ hosts: [host(2, "zeus")], loaded: true, error: null });
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().updateDraftConfig(draft.draftId, { hostId: 2 });
      useChatDraftStore.getState().updateDraftInput(draft.draftId, "hello");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      vi.mocked(materializeAndSend).mockImplementationOnce(() => new Promise(() => {}));
      const { container, findByText } = renderSurface();
      fireEvent.keyDown(container.querySelector("textarea")!, { key: "Enter" });
      expect(await findByText("Setting up on zeus…")).toBeInTheDocument();
    });

    it("drops a device that no longer exists once the device list has loaded", async () => {
      useHostsStore.setState({ hosts: [host(2, "zeus")], loaded: true, error: null });
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().updateDraftConfig(draft.draftId, { hostId: 9 });
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      renderSurface();
      await vi.waitFor(() =>
        expect(
          useChatDraftStore.getState().draftsById[draft.draftId].hostId,
        ).toBeNull(),
      );
    });

    it("keeps the device while the device list failed to load", () => {
      useHostsStore.setState({ hosts: [], loaded: true, error: "db down" });
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().updateDraftConfig(draft.draftId, { hostId: 9 });
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      renderSurface();
      expect(useChatDraftStore.getState().draftsById[draft.draftId].hostId).toBe(9);
    });

    it("keeps the device while a retry after a failed load is in flight", async () => {
      useHostsStore.setState({ hosts: [], loaded: true, error: "db down" });
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().updateDraftConfig(draft.draftId, { hostId: 9 });
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      let finishRetry: (hosts: HostView[]) => void = () => {};
      vi.mocked(hostsList).mockImplementationOnce(
        () => new Promise((resolve) => (finishRetry = resolve)),
      );
      renderSurface();

      // The retry clears the error but still holds the failed load's
      // empty list.
      let retry: Promise<void> = Promise.resolve();
      act(() => {
        retry = useHostsStore.getState().refresh();
      });
      expect(useHostsStore.getState()).toMatchObject({
        hosts: [],
        loading: true,
        error: null,
      });
      expect(useChatDraftStore.getState().draftsById[draft.draftId].hostId).toBe(9);

      await act(async () => {
        finishRetry([host(9, "zeus")]);
        await retry;
      });
      expect(useChatDraftStore.getState().draftsById[draft.draftId].hostId).toBe(9);
    });
  });

  describe("Thread Scope redesign — deferred worktree creation on submit", () => {
    it("a new project chat defaults to creating a worktree on submit", async () => {
      vi.mocked(materializeAndSend).mockResolvedValueOnce({
        success: true,
        workspaceId: "ws-worktree",
        paneId: "pane-new",
        threadId: "tid-w",
      });
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().updateDraftInput(draft.draftId, "hello");
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { container } = renderSurface();
      const ta = container.querySelector("textarea") as HTMLTextAreaElement;
      fireEvent.keyDown(ta, { key: "Enter" });
      await vi.waitFor(() => {
        expect(materializeAndSend).toHaveBeenCalled();
      });
      const call = vi.mocked(materializeAndSend).mock.calls[0];
      // (draft, text, cwd, actions, skillBodies, attachmentBlock,
      //  imagePayloads, imageDisplaySources, worktreeProjectPath)
      expect(call[8]).toBe("/projects/foo");
    });

    it("explicitly selecting the current checkout skips worktree creation on submit", async () => {
      vi.mocked(materializeAndSend).mockResolvedValueOnce({
        success: true,
        workspaceId: "ws-project",
        paneId: "pane-new",
        threadId: "tid-c",
      });
      const draft = useChatDraftStore
        .getState()
        .getOrCreateProjectDraft("/projects/foo");
      useChatDraftStore.getState().updateDraftInput(draft.draftId, "hello");
      useChatDraftStore
        .getState()
        .updateDraftConfig(draft.draftId, { checkoutMode: "current" });
      useChatDraftStore.getState().setActiveDraft(draft.draftId);
      const { container } = renderSurface();
      const ta = container.querySelector("textarea") as HTMLTextAreaElement;
      fireEvent.keyDown(ta, { key: "Enter" });
      await vi.waitFor(() => {
        expect(materializeAndSend).toHaveBeenCalled();
      });
      const call = vi.mocked(materializeAndSend).mock.calls[0];
      expect(call[8]).toBeNull();
    });
  });
});
