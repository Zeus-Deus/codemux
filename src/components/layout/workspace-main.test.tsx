/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";

import type { WorkflowRunItem } from "@/lib/agent-chat/types";
import type { TasksSnapshot } from "@/tauri/events";
import { ChatTranscript } from "@/components/chat/ChatTranscript";
import type { WorkspaceSnapshot } from "@/tauri/types";

// ── Mutable mock state ──
const state = {
  workspace: null as WorkspaceSnapshot | null,
  workspaces: null as WorkspaceSnapshot[] | null,
  cacheProbe: false,
  enableAgentChat: false,
  enableLazy: false,
  activeDraftId: null as string | null,
  workflowRun: null as WorkflowRunItem | null,
  tasks: null as TasksSnapshot | null,
  rightPanelTabs: {} as Record<string, string | null>,
  rightPanelMaximized: false,
  detailsCardPinned: false,
  rightPanelWidth: 320,
  setRightPanelRowWidth: vi.fn(),
  panelWidths: [] as number[],
  panelResets: 0,
};

vi.mock("@/components/workflow/use-workspace-workflow", () => ({
  useWorkspaceWorkflow: () => ({ run: state.workflowRun, threadId: null }),
}));

vi.mock("@/hooks/use-active-chat-tasks", () => ({
  useActiveChatTasks: () => ({ threadId: null, tasks: state.tasks }),
}));

// Child rows → sentinels so we can assert which chrome rendered.
vi.mock("./tab-bar", () => ({
  TabBar: () => <div data-testid="tab-bar" />,
}));
vi.mock("./preset-bar", () => ({
  PresetBar: () => <div data-testid="preset-bar" />,
}));
vi.mock("./pane-container", () => ({
  PaneContainer: ({ workspace }: { workspace: WorkspaceSnapshot }) => state.cacheProbe ? (
    <section key={workspace.workspace_id} data-testid="pane-container">
      <textarea data-testid="composer" />
      <ChatTranscript workspaceId={workspace.workspace_id} threadKey={`thread-${workspace.workspace_id}`}
        provider="claude" cwd="/p" streaming={false}
        messages={[{ kind: "assistant_message", id: workspace.workspace_id, seq: 1, text: workspace.workspace_id, streaming: false, turn_id: "t" }]}
        onRespondToRequest={vi.fn()} onAcceptPlan={vi.fn()} onRejectPlan={vi.fn()} />
    </section>
  ) : <div data-testid="pane-container" />,
}));
vi.mock("@/components/chat/MessageList", () => ({
  MessageList: ({ messages }: { messages: { id: string }[] }) => <div data-slot="transcript-list"><button>{messages[0].id}</button></div>,
}));
vi.mock("./right-panel", () => ({
  RightPanel: ({ activeTab }: { activeTab: string | null }) => (
    <div data-testid="right-panel" data-active-tab={activeTab ?? ""} />
  ),
}));
vi.mock("@/components/diff/DiffPane", () => ({
  DiffPane: () => <div data-testid="diff-pane" />,
}));
vi.mock("@/components/chat/DraftChatSurface", () => ({
  DraftChatSurface: () => <div data-testid="draft-surface" />,
}));
vi.mock("@/components/editor/EditorPane", () => ({
  EditorPane: () => <div data-testid="editor-pane" />,
}));
vi.mock("@/components/overlays/project-onboarding", () => ({
  ProjectOnboarding: () => <div data-testid="onboarding" />,
}));

vi.mock("@/stores/app-store", () => ({
  useActiveWorkspace: () => state.workspace,
  useAppStore: vi.fn((sel: (s: unknown) => unknown) =>
    sel({ appState: { workspaces: state.workspaces ?? (state.workspace ? [state.workspace] : []) } }),
  ),
}));

vi.mock("@/stores/chat-draft-store", () => ({
  useChatDraftStore: vi.fn((sel: (s: unknown) => unknown) =>
    sel({
      activeDraftId: state.activeDraftId,
      draftsById: state.activeDraftId
        ? { [state.activeDraftId]: { draftId: state.activeDraftId } }
        : {},
    }),
  ),
}));

vi.mock("@/stores/feature-flags", () => ({
  useFeatureFlags: vi.fn((sel: (s: unknown) => unknown) =>
    sel({
      enableAgentChat: state.enableAgentChat,
      enableLazyWorkspaceCreation: state.enableLazy,
    }),
  ),
}));

vi.mock("@/stores/ui-store", () => ({
  useUIStore: Object.assign(
    vi.fn((sel: (s: unknown) => unknown) =>
      sel({
        onboardingProjectDir: null,
        setOnboardingProjectDir: vi.fn(),
        rightPanelTabs: state.rightPanelTabs,
        rightPanelWidth: state.rightPanelWidth,
        rightPanelRowWidth: 0,
        rightPanelMaximized: state.rightPanelMaximized,
        workspaceDetailsHosted: state.detailsCardPinned,
        workspaceDetailsMode: "pinned",
        workspaceDetailsOpen: state.detailsCardPinned,
        setRightPanelWidth: (width: number) => state.panelWidths.push(width),
        resetRightPanelWidth: () => {
          state.panelResets += 1;
        },
      }),
    ),
    {
      getState: () => ({
        setRightPanelWidth: (width: number) => state.panelWidths.push(width),
        resetRightPanelWidth: () => {
          state.panelResets += 1;
        },
        setRightPanelRowWidth: state.setRightPanelRowWidth,
      }),
    },
  ),
}));

vi.mock("@/tauri/commands", () => ({
  dbGetUiState: vi.fn().mockResolvedValue(null),
  dbSetUiState: vi.fn().mockResolvedValue(undefined),
}));

import { WorkspaceMain } from "./workspace-main";
import { dbGetUiState, dbSetUiState } from "@/tauri/commands";
import { RIGHT_PANEL_WIDTH_UI_KEY } from "@/lib/right-panel-width";

function makeWorkspace(
  overrides: Partial<WorkspaceSnapshot> = {},
): WorkspaceSnapshot {
  return {
    workspace_id: "ws-1",
    title: "demo",
    workspace_type: "standard",
    cwd: "/p",
    git_branch: "main",
    git_ahead: 0,
    git_behind: 0,
    git_additions: 0,
    git_deletions: 0,
    git_changed_files: 0,
    notification_count: 0,
    latest_agent_state: null,
    worktree_path: null,
    project_root: "/p",
    pr_number: null,
    pr_state: null,
    pr_url: null,
    linked_issue: null,
    notifications_muted: false,
    tabs: [
      {
        tab_id: "tab-1",
        kind: "terminal",
        title: "sh",
        surface_id: "surface-1",
        browser_id: null,
        icon: null,
      },
    ],
    active_tab_id: "tab-1",
    active_surface_id: "surface-1",
    surfaces: [
      {
        surface_id: "surface-1",
        title: "s",
        active_pane_id: "pane-1",
        root: { kind: "terminal", pane_id: "pane-1", session_id: "sess-1", title: "sh" },
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  state.workspace = makeWorkspace();
  state.workspaces = null;
  state.cacheProbe = false;
  state.enableAgentChat = false;
  state.enableLazy = false;
  state.activeDraftId = null;
  state.workflowRun = null;
  state.tasks = null;
  state.rightPanelTabs = {};
  state.rightPanelMaximized = false;
  state.detailsCardPinned = false;
  state.rightPanelWidth = 320;
  state.panelWidths = [];
  state.panelResets = 0;
});

afterEach(cleanup);

function cacheWorkspace(id: string) {
  return makeWorkspace({ workspace_id: id, surfaces: [{ surface_id: "surface-1", title: "Chat", active_pane_id: `pane-${id}`,
    root: { kind: "agent_chat", pane_id: `pane-${id}`, title: "Chat", thread_id: `thread-${id}`, provider: "claude", cwd: "/p" } }] });
}
it("reuses transcript DOM across sole-chat workspaces but remounts the composer", () => {
  state.enableAgentChat = state.cacheProbe = true;
  const a = cacheWorkspace("a");
  const b = cacheWorkspace("b");
  state.workspaces = [a, b];
  state.workspace = a;
  const view = render(<WorkspaceMain />);
  const row = view.getByText("a");
  const composer = view.getByTestId("composer");
  state.workspace = b;
  view.rerender(<WorkspaceMain />);
  state.workspace = a;
  view.rerender(<WorkspaceMain />);
  expect(view.getByText("a")).toBe(row);
  expect(view.getByTestId("composer")).not.toBe(composer);
});

it("does not remount the live pane/composer or transcript when adding a second tab", () => {
  state.enableAgentChat = state.cacheProbe = true;
  const a = cacheWorkspace("a");
  state.workspace = a;
  const view = render(<WorkspaceMain />);
  const composer = view.getByTestId("composer");
  const row = view.getByText("a");
  state.workspace = { ...a, tabs: [...a.tabs, { ...a.tabs[0], tab_id: "extra" }] };
  view.rerender(<WorkspaceMain />);
  expect(view.getByTestId("composer")).toBe(composer);
  expect(view.getByText("a")).toBe(row);
  expect(view.container.querySelectorAll('[data-transcript-cache-host]')).toHaveLength(1);
});

it.each(["terminal", "browser", "editor", "diff", "split", "draft", "none"])("uses the prior %s route without leasing an incompatible transcript", async (route) => {
  state.enableAgentChat = state.cacheProbe = true;
  const a = cacheWorkspace("a");
  const b = cacheWorkspace("b");
  state.workspaces = [a, b]; state.workspace = a;
  const view = render(<WorkspaceMain />);
  const row = view.getByText("a");
  state.workspace = b; view.rerender(<WorkspaceMain />);
  const other = makeWorkspace({ workspace_id: "other" });
  if (route === "editor" || route === "diff" || route === "browser") other.tabs[0].kind = route;
  if (route === "split") other.surfaces[0].root = { kind: "split", pane_id: "split", direction: "horizontal", child_sizes: [1], children: [a.surfaces[0].root] };
  state.workspace = route === "none" ? null : other;
  if (route === "draft") { state.enableLazy = true; state.activeDraftId = "draft"; }
  view.rerender(<WorkspaceMain />);
  if (route === "draft") await view.findByTestId("draft-surface");
  if (route === "editor") await view.findByTestId("editor-pane");
  if (route === "diff") await view.findByTestId("diff-pane");
  const providerUnmounted = route === "draft" || route === "none";
  expect(row.isConnected).toBe(!providerUnmounted);
  expect(view.container.querySelectorAll('[data-transcript-cache-host]')).toHaveLength(providerUnmounted ? 0 : 2);
  if (!providerUnmounted) {
    expect(row.closest('[data-transcript-cache-parking]')).not.toBeNull();
    expect(view.container.querySelector('[data-transcript-cache-slot]')).toBeNull();
  }
});
it.each(["delete", "thread", "provider", "cwd", "conversion"])("promptly evicts hidden %s invalidation without remounting the active transcript", (change) => {
  state.enableAgentChat = state.cacheProbe = true;
  const a = cacheWorkspace("a"); const b = cacheWorkspace("b");
  state.workspaces = [a, b]; state.workspace = a;
  const view = render(<WorkspaceMain />);
  const row = view.getByText("a");
  state.workspace = b; view.rerender(<WorkspaceMain />);
  const active = view.getByText("b");
  const changed = structuredClone(a);
  if (changed.surfaces[0].root.kind !== "agent_chat") throw Error("fixture");
  if (change === "thread") changed.surfaces[0].root.thread_id = "new-thread";
  if (change === "provider") changed.surfaces[0].root.provider = "codex";
  if (change === "cwd") changed.surfaces[0].root.cwd = "/new-project";
  if (change === "conversion") changed.surfaces[0].root = { kind: "terminal", pane_id: "new", session_id: "session", title: "sh" };
  state.workspaces = change === "delete" ? [b] : [changed, b];
  view.rerender(<WorkspaceMain />);
  expect(row.isConnected).toBe(false);
  expect(view.getByText("b")).toBe(active);
});

describe("WorkspaceMain chrome rows", () => {
  it("renders legacy TabBar + PresetBar when the Agent Chat Beta is OFF", () => {
    state.enableAgentChat = false;
    const { getByTestId } = render(<WorkspaceMain />);
    expect(getByTestId("tab-bar")).toBeInTheDocument();
    expect(getByTestId("preset-bar")).toBeInTheDocument();
    expect(getByTestId("pane-container")).toBeInTheDocument();
  });

  it("drops TabBar + PresetBar when the Agent Chat Beta is ON (GUI chrome)", () => {
    state.enableAgentChat = true;
    const { queryByTestId, getByTestId } = render(<WorkspaceMain />);
    expect(queryByTestId("tab-bar")).toBeNull();
    expect(queryByTestId("preset-bar")).toBeNull();
    // Pane content still renders — only the stacked chrome rows drop.
    expect(getByTestId("pane-container")).toBeInTheDocument();
  });

  it("reserves only local top clearance for a non-chat GUI surface", () => {
    state.enableAgentChat = true;
    const { getByTestId } = render(<WorkspaceMain />);
    expect(getByTestId("workspace-content-surface")).toHaveClass("pt-10");
  });

  it("lets a sole-root chat reclaim the top edge beneath the floating islands", () => {
    state.enableAgentChat = true;
    state.workspace = makeWorkspace({
      surfaces: [
        {
          surface_id: "surface-1",
          title: "Agent Chat",
          active_pane_id: "pane-chat",
          root: {
            kind: "agent_chat",
            pane_id: "pane-chat",
            title: "Agent Chat",
            thread_id: "thread-1",
            provider: "claude",
            cwd: "/p",
          },
        },
      ],
    });

    const { getByTestId } = render(<WorkspaceMain />);
    expect(getByTestId("workspace-content-surface")).not.toHaveClass("pt-10");
  });

  it("gives a pinned details card its own lane beside a sole chat", () => {
    state.enableAgentChat = true;
    state.workspace = makeWorkspace({ surfaces: [SOLE_CHAT_SURFACE] });
    const { getByTestId, rerender } = render(<WorkspaceMain />);
    const surface = getByTestId("workspace-content-surface");
    expect(surface.style.paddingRight).toBe("");
    state.detailsCardPinned = true;
    rerender(<WorkspaceMain />);
    expect(surface.style.paddingRight).toBe("18.125rem");
  });

  it("leaves a terminal surface edge to edge under a pinned card", () => {
    state.enableAgentChat = true;
    state.detailsCardPinned = true;
    const { getByTestId } = render(<WorkspaceMain />);
    expect(getByTestId("workspace-content-surface").style.paddingRight).toBe("");
  });
});

const SOLE_CHAT_SURFACE: WorkspaceSnapshot["surfaces"][number] = {
  surface_id: "surface-1",
  title: "Agent Chat",
  active_pane_id: "pane-chat",
  root: {
    kind: "agent_chat",
    pane_id: "pane-chat",
    title: "Agent Chat",
    thread_id: "thread-1",
    provider: "claude",
    cwd: "/p",
  },
};

describe("WorkspaceMain draft branch chrome", () => {
  it("uses the chat draft on mobile even with desktop lazy creation disabled", async () => {
    state.enableLazy = false;
    state.activeDraftId = "draft-1";
    const view = render(<WorkspaceMain mobile />);
    expect(await view.findByTestId("draft-surface")).toBeInTheDocument();
    expect(view.queryByTestId("preset-bar")).not.toBeInTheDocument();
  });

  it("renders the legacy PresetBar above the draft surface when the Beta is OFF", async () => {
    state.enableLazy = true;
    state.activeDraftId = "draft-1";
    state.enableAgentChat = false;
    const { getByTestId, findByTestId } = render(<WorkspaceMain />);
    expect(getByTestId("preset-bar")).toBeInTheDocument();
    expect(await findByTestId("draft-surface")).toBeInTheDocument();
  });

  it("drops the legacy PresetBar for a draft when the Beta is ON (the GUI draft titlebar owns preset launch)", () => {
    // Regression coverage: the draft branch used to render PresetBar
    // unconditionally, so pressing "+" in GUI mode flashed the legacy
    // preset strip until the workspace materialised.
    state.enableLazy = true;
    state.activeDraftId = "draft-1";
    state.enableAgentChat = true;
    const { queryByTestId, getByTestId } = render(<WorkspaceMain />);
    expect(queryByTestId("preset-bar")).toBeNull();
    expect(getByTestId("draft-surface")).toBeInTheDocument();
  });
});

describe("WorkspaceMain right-panel stale-tab guard", () => {
  it("coerces a persisted 'orchestration' tab to 'files' when no workflow run exists", async () => {
    state.rightPanelTabs = { "ws-1": "orchestration" };
    state.workflowRun = null;
    const { findByTestId } = render(<WorkspaceMain />);
    expect((await findByTestId("right-panel")).dataset.activeTab).toBe("files");
  });

  it("keeps 'orchestration' active when a workflow run exists", () => {
    state.rightPanelTabs = { "ws-1": "orchestration" };
    state.workflowRun = {
      kind: "workflow_run",
      id: "wf-item-1",
      seq: 0,
      workflowId: "wf-1",
      status: "running",
      name: null,
      description: null,
      script: null,
      plannedPhases: [],
      phases: [],
      resultText: null,
      totalTokens: null,
      agentCount: null,
      startedAt: 0,
      durationMs: null,
      approvalRequestId: null,
    };
    const { getByTestId } = render(<WorkspaceMain />);
    expect(getByTestId("right-panel").dataset.activeTab).toBe("orchestration");
  });

  it("leaves a non-orchestration persisted tab untouched", () => {
    state.rightPanelTabs = { "ws-1": "changes" };
    state.workflowRun = null;
    const { getByTestId } = render(<WorkspaceMain />);
    expect(getByTestId("right-panel").dataset.activeTab).toBe("changes");
  });

  it("coerces a persisted 'tasks' tab to 'files' when the focused pane has no tasks", () => {
    state.rightPanelTabs = { "ws-1": "tasks" };
    const { getByTestId } = render(<WorkspaceMain />);
    expect(getByTestId("right-panel").dataset.activeTab).toBe("files");
  });

  it("keeps 'tasks' active while the focused chat has a task snapshot", () => {
    state.rightPanelTabs = { "ws-1": "tasks" };
    state.tasks = {
      explanation: null,
      tasks: [
        {
          task_id: "one",
          title: "First task",
          status: "pending",
          detail: null,
          blocked_by: [],
        },
      ],
    };
    const { getByTestId } = render(<WorkspaceMain />);
    expect(getByTestId("right-panel").dataset.activeTab).toBe("tasks");
  });
});

// Full expand ("⤢" in the titlebar's fixed cluster) hands the panel the whole
// content row. The workspace column collapses to zero width rather than
// unmounting, so terminals keep their PTYs and the transcript keeps its
// scroll position — and the panel drops its inline width rather than
// overwriting it, which is what makes the restore exact and free.
describe("WorkspaceMain right-panel full expand", () => {
  it("overlays mobile tools without shrinking the mounted conversation", () => {
    state.enableAgentChat = true;
    state.rightPanelTabs = { "ws-1": "files" };
    const view = render(<WorkspaceMain mobile />);
    expect(view.getByTestId("right-panel-column")).toHaveClass("absolute", "inset-0");
    const conversation = view.getByTestId("workspace-content-column");
    expect(conversation).toHaveClass("flex-1");
    expect(conversation).not.toHaveClass("w-0");
    expect(conversation).toHaveAttribute("inert");
    expect(conversation).toHaveAttribute("aria-hidden", "true");
    state.rightPanelTabs = {};
    view.rerender(<WorkspaceMain mobile />);
    expect(view.getByTestId("workspace-content-column")).toBe(conversation);
    expect(conversation).not.toHaveAttribute("inert");
  });

  it("gives the panel a fixed width beside a flexible workspace column normally", () => {
    state.enableAgentChat = true;
    state.rightPanelTabs = { "ws-1": "files" };
    const { getByTestId } = render(<WorkspaceMain />);

    expect(getByTestId("right-panel-column").style.width).toBe("320px");
    expect(getByTestId("right-panel-column")).toHaveClass("shrink-0");
    expect(getByTestId("workspace-content-column")).toHaveClass("flex-1");
    expect(getByTestId("right-panel-resizer")).toBeInTheDocument();
  });

  describe("with a measured content row", () => {
    const rowWidth = 800;
    let rectSpy: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe() {}
          disconnect() {}
        },
      );
      rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
        width: rowWidth,
        height: 600,
      } as DOMRect);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      rectSpy.mockRestore();
    });

    // The measurement only caps a panel that would squeeze the workspace
    // column; a stored width that fits is drawn as it is.
    it("keeps a stored width that fits as it is", () => {
      state.enableAgentChat = true;
      state.rightPanelTabs = { "ws-1": "files" };
      state.rightPanelWidth = 400;
      const { getByTestId } = render(<WorkspaceMain />);
      expect(getByTestId("right-panel-column").style.width).toBe("400px");
    });

    it("caps a wide stored width so the workspace column keeps its room", () => {
      state.enableAgentChat = true;
      state.rightPanelTabs = { "ws-1": "files" };
      state.rightPanelWidth = 3000;
      const { getByTestId } = render(<WorkspaceMain />);
      // min(800 * 0.75, 800 - 240) = 560
      expect(getByTestId("right-panel-column").style.width).toBe("560px");
    });
  });

  it("swaps to a flexible panel and a zero-width workspace column when expanded", () => {
    state.enableAgentChat = true;
    state.rightPanelTabs = { "ws-1": "files" };
    state.rightPanelMaximized = true;
    const { getByTestId, queryByTestId } = render(<WorkspaceMain />);

    const panel = getByTestId("right-panel-column");
    // No inline width at all — the stored one is left untouched, so
    // restoring returns to it exactly.
    expect(panel.style.width).toBe("");
    expect(panel).toHaveClass("flex-1");

    const workspace = getByTestId("workspace-content-column");
    expect(workspace).toHaveClass("w-0", "flex-none");
    // Still mounted: the pane tree keeps its terminals and scroll state.
    expect(workspace.querySelector("[data-testid=\'pane-container\']")).not.toBeNull();

    // Nothing left to drag the boundary against.
    expect(queryByTestId("right-panel-resizer")).toBeNull();
  });

  it("ignores a stale expand flag while the panel is collapsed", () => {
    state.enableAgentChat = true;
    state.rightPanelTabs = {};
    state.rightPanelMaximized = true;
    const { getByTestId } = render(<WorkspaceMain />);
    expect(getByTestId("workspace-content-column")).toHaveClass("flex-1");
  });
});

describe("WorkspaceMain content row measurement", () => {
  afterEach(() => vi.unstubAllGlobals());

  // The panel is clamped against this row. WorkspaceMain renders nothing
  // until a workspace exists, so the row mounts *after* the first render —
  // and has to be measured then, not only on mount.
  it("measures the row when it mounts after the first render", () => {
    const observed: Element[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(el: Element) {
          observed.push(el);
        }
        disconnect() {}
      },
    );
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 990 } as DOMRect);
    try {
      state.workspace = null;
      const view = render(<WorkspaceMain />);
      expect(observed).toHaveLength(0);

      state.workspace = makeWorkspace();
      view.rerender(<WorkspaceMain />);
      expect(observed).toHaveLength(1);
      expect(state.setRightPanelRowWidth).toHaveBeenLastCalledWith(990);
    } finally {
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  // Regression: the observer attached in an effect keyed on a stable ref
  // object. A first mount through an early return (no workspace yet) left
  // the ref null, and the effect never re-ran once the row appeared, so the
  // published row width stayed 0 for the session.
  it("starts measuring once the row mounts after an early return", () => {
    const observers: { cb: ResizeObserverCallback; el: Element | null }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        entry: { cb: ResizeObserverCallback; el: Element | null };
        constructor(cb: ResizeObserverCallback) {
          this.entry = { cb, el: null };
          observers.push(this.entry);
        }
        observe(el: Element) {
          this.entry.el = el;
        }
        disconnect() {}
      },
    );
    state.workspace = null;
    const view = render(<WorkspaceMain />);
    expect(observers).toHaveLength(0);

    state.workspace = makeWorkspace();
    view.rerender(<WorkspaceMain />);
    expect(observers).toHaveLength(1);
    expect(observers[0].el).toHaveClass("flex", "flex-1");

    act(() => {
      observers[0].cb(
        [{ contentRect: { width: 1200 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });
    expect(state.setRightPanelRowWidth).toHaveBeenLastCalledWith(1200);
  });
});

// The seam was pointer-only and could not be reset after an over-drag.
describe("WorkspaceMain right panel resizer keyboard and reset", () => {
  it("is focusable and reports the panel width", () => {
    state.rightPanelTabs = { "ws-1": "files" };
    const { getByRole } = render(<WorkspaceMain />);
    const seam = getByRole("separator", { name: "Resize right panel" });
    expect(seam).toHaveAttribute("tabindex", "0");
    expect(seam).toHaveAttribute("aria-valuenow", "320");
    expect(seam).toHaveAttribute("aria-valuemin", "360");
  });

  it("grows the panel when the seam moves left and persists it", () => {
    state.rightPanelTabs = { "ws-1": "files" };
    const { getByRole } = render(<WorkspaceMain />);
    const seam = getByRole("separator", { name: "Resize right panel" });
    fireEvent.keyDown(seam, { key: "ArrowLeft", shiftKey: true });
    expect(state.panelWidths).toEqual([384]);
    expect(dbSetUiState).toHaveBeenCalledWith(RIGHT_PANEL_WIDTH_UI_KEY, "384");

    fireEvent.keyDown(seam, { key: "ArrowRight" });
    // 320 - 16 is under the floor, so it clamps to the minimum.
    expect(state.panelWidths[1]).toBe(360);
  });

  it("resets to the default width on double-click", () => {
    state.rightPanelTabs = { "ws-1": "files" };
    const { getByRole } = render(<WorkspaceMain />);
    fireEvent.doubleClick(getByRole("separator", { name: "Resize right panel" }));
    // Back to the window-relative default, with the saved width cleared so
    // a restart does not restore the dragged one.
    expect(state.panelResets).toBe(1);
    expect(state.panelWidths).toEqual([]);
    expect(dbSetUiState).toHaveBeenLastCalledWith(RIGHT_PANEL_WIDTH_UI_KEY, "");
  });

  it("keeps the default after a reset was saved", async () => {
    vi.mocked(dbGetUiState).mockResolvedValueOnce("");
    render(<WorkspaceMain />);
    await act(async () => {});
    expect(state.panelResets).toBe(0);
    expect(state.panelWidths).toEqual([]);
  });

  it("restores a saved width through the drag setter", async () => {
    vi.mocked(dbGetUiState).mockResolvedValueOnce("480");
    render(<WorkspaceMain />);
    await act(async () => {});
    expect(state.panelResets).toBe(0);
    expect(state.panelWidths).toEqual([480]);
  });
});
