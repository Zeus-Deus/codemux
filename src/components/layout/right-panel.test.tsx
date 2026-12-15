/// <reference types="@testing-library/jest-dom/vitest" />
import { mockMobileLayout } from "@/components/mobile/test-layout";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { EditorView } from "@codemirror/view";
import * as clipboard from "@/lib/clipboard";
import * as commands from "@/tauri/commands";

import { openSubagent } from "@/components/chat/subagent-navigation";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { WorkflowRunItem } from "@/lib/agent-chat/types";
import type { ProviderRuntimeEvent, TasksSnapshot } from "@/tauri/events";
import type {
  AgentBrowserSession,
  AgentChatProviderKind,
  AppStateSnapshot,
  PaneNodeSnapshot,
  WorkspaceSnapshot,
} from "@/tauri/types";
import { useAgentChatStore } from "@/stores/agent-chat-store";
import { useAppStore } from "@/stores/app-store";
import { useEditorStore } from "@/stores/editor-store";
import {
  DEFAULT_RIGHT_PANEL_PANES,
  RIGHT_PANEL_EMPTY,
  useUIStore,
} from "@/stores/ui-store";

// ── Mocks ──
// Sub-panels are irrelevant to deck wiring — stub them out.
vi.mock("@/components/workspace/file-tree-panel", () => ({
  FileTreePanel: () => {
    mocks.fileTreeRenders += 1;
    return <div data-testid="file-tree-panel" />;
  },
}));
vi.mock("@/components/workspace/changes-panel", () => ({
  ChangesPanel: (props: {
    headerActions?: React.ReactNode;
    selectedFile?: { path: string; staged: boolean } | null;
    onOpenDiff?: (path: string, staged: boolean) => void;
    renderInlineDiff?: (onBack: () => void) => React.ReactNode;
  }) => (
    <div data-testid="changes-panel">
      <div data-testid="changes-summary">{props.headerActions}</div>
      <button type="button" onClick={() => props.onOpenDiff?.("src/a.ts", false)}>
        pick src/a.ts
      </button>
      {props.selectedFile && (
        <div
          data-testid="changes-selected"
          data-path={props.selectedFile.path}
          data-staged={String(props.selectedFile.staged)}
        >
          {props.renderInlineDiff?.(() => {})}
        </div>
      )}
    </div>
  ),
}));
vi.mock("@/components/workspace/review-panel", () => ({
  ReviewPanel: () => <div data-testid="review-panel" />,
}));
vi.mock("@/components/workflow/orchestration-panel", () => ({
  OrchestrationPanel: () => <div data-testid="orchestration-panel-stub" />,
}));
vi.mock("@/components/diff/DiffPane", () => ({
  DiffPane: (props: { headerActions?: React.ReactNode }) => (
    <div data-testid="diff-pane-stub">{props.headerActions}</div>
  ),
}));
// The browser pane's body is a WebSocket screencast onto a canvas — not
// jsdom-testable. Stub it to a sentinel so the deck wiring (which session
// the pane is mounted against) is what's asserted.
vi.mock("@/components/browser/BrowserPane", () => ({
  BrowserPane: (props: Record<string, unknown>) => (
    <div
      data-testid="browser-pane-stub"
      data-browser-id={props.browserId as string}
      data-workspace-id={props.workspaceId as string}
      data-hide-toolbar={String(props.hideToolbar)}
    />
  ),
}));

const mocks = vi.hoisted(() => ({
  workflow: { run: null as WorkflowRunItem | null, threadId: null as string | null },
  tasks: null as TasksSnapshot | null,
  tasksProvider: "claude" as AgentChatProviderKind,
  // Whether the focused chat thread is mid-run. Feeds the status foot's
  // "agents working" count.
  tasksStreaming: true,
  // `titlebarOverlay` = "TitleBar renders the floating overlay, not the
  // in-flow legacy h-9 bar"; `remote` = the web remote client, which has no
  // native window controls and (therefore) no overlay drag layer either.
  titlebarOverlay: true,
  remote: false,
  dock: vi.fn().mockResolvedValue(undefined),
  undock: vi.fn().mockResolvedValue(undefined),
  createTab: vi.fn().mockResolvedValue("tab-1"),
  fileTreeRenders: 0,
}));
vi.mock("@/components/workflow/use-workspace-workflow", () => ({
  useWorkspaceWorkflow: () => mocks.workflow,
}));
vi.mock("@/hooks/use-active-chat-tasks", () => ({
  useActiveChatTasks: () => ({
    threadId: "thread-1",
    provider: mocks.tasksProvider,
    tasks: mocks.tasks,
    streaming: mocks.tasksStreaming,
  }),
}));
vi.mock("@/hooks/use-gui-chrome", () => ({
  useTitlebarOverlay: () => mocks.titlebarOverlay,
}));
vi.mock("@/components/remote/is-remote-client", () => ({
  isRemoteClient: () => mocks.remote,
}));
vi.mock("@/tauri/commands", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/tauri/commands")>()),
  dockBrowserInRightPanel: (...a: unknown[]) => mocks.dock(...a),
  undockBrowserFromRightPanel: (...a: unknown[]) => mocks.undock(...a),
  createTab: (...a: unknown[]) => mocks.createTab(...a),
}));

import { RightPanel } from "./right-panel";
import { docEditorTabId, docPaneId } from "./right-panel/pane-registry";

function chatPane(threadId: string | null): PaneNodeSnapshot {
  return {
    kind: "agent_chat",
    pane_id: "pane-chat",
    title: "Agent Chat",
    thread_id: threadId,
    provider: "claude",
    cwd: "/p",
  };
}

function makeWorkspace(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  const root = chatPane("thread-1");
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
      { tab_id: "tab-chat", kind: "terminal", title: "Agent Chat", surface_id: "surface-1", browser_id: null, icon: null },
    ],
    active_tab_id: "tab-chat",
    active_surface_id: "surface-1",
    surfaces: [{ surface_id: "surface-1", title: "s", active_pane_id: root.pane_id, root }],
    ...overrides,
  };
}

function makeRun(overrides: Partial<WorkflowRunItem> = {}): WorkflowRunItem {
  return {
    kind: "workflow_run",
    id: "wf-item-1",
    seq: 0,
    workflowId: "wf-1",
    status: "running",
    name: "Audit route auth",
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
    ...overrides,
  };
}

function renderDeck(
  props: Partial<React.ComponentProps<typeof RightPanel>> = {},
) {
  return render(
    <TooltipProvider>
      <RightPanel
        workspace={props.workspace ?? makeWorkspace()}
        activeTab={props.activeTab ?? "files"}
      />
    </TooltipProvider>,
  );
}

function makeBrowserSession(
  overrides: Partial<AgentBrowserSession> = {},
): AgentBrowserSession {
  return {
    session_id: "agent-browser-1",
    workspace_id: "ws-1",
    cli_session_name: "ws-demo-abc123",
    stream_url: "ws://localhost:9223",
    current_url: "https://example.com/docs",
    is_active: true,
    pane_id: null,
    browser_id: null,
    user_dismissed: false,
    right_panel_docked: false,
    ...overrides,
  };
}

/** Put the browser tab in the deck, the way opening it from `+` would. */
function openBrowserPane() {
  useUIStore.setState({
    rightPanelPanes: { "ws-1": [...DEFAULT_RIGHT_PANEL_PANES, "browser"] },
    rightPanelTabs: { "ws-1": "browser" },
  });
}

function seedBrowserSession(session: AgentBrowserSession | null) {
  useAppStore.setState({
    appState: {
      schema_version: 1,
      active_workspace_id: "ws-1",
      workspaces: [],
      terminal_sessions: [],
      browser_sessions: [],
      agent_browser_sessions: session ? [session] : [],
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

beforeEach(() => {
  useEditorStore.setState({ tabs: {} });
  useUIStore.setState({
    rightPanelTabs: {},
    rightPanelPanes: {},
    rightPanelDismissedPanes: {},
    rightPanelWidth: 320,
  });
  mocks.dock.mockClear();
  mocks.undock.mockClear();
  useAppStore.setState({ appState: null });
});

afterEach(() => {
  cleanup();
  mocks.workflow = { run: null, threadId: null };
  mocks.tasks = null;
  mocks.tasksProvider = "claude";
  mocks.tasksStreaming = true;
  mocks.titlebarOverlay = true;
  mocks.remote = false;
  mocks.createTab.mockClear();
});

describe("phone workspace tools", () => {
  beforeEach(mockMobileLayout);
  afterEach(() => vi.unstubAllGlobals());

  it("uses the editable browser toolbar in place of a second navigation row", () => {
    seedBrowserSession(makeBrowserSession({ right_panel_docked: true }));
    openBrowserPane();
    renderDeck({ activeTab: "browser" });
    expect(screen.getByTestId("browser-pane-stub")).toHaveAttribute("data-hide-toolbar", "false");
    expect(screen.queryByTestId("right-panel-pane-bar")).toBeNull();
  });

  it("lets a phone retry a failed browser connection in the same workspace", async () => {
    mocks.dock.mockClear().mockRejectedValueOnce("Desktop offline");
    seedBrowserSession(makeBrowserSession({ right_panel_docked: false }));
    openBrowserPane();
    renderDeck({ activeTab: "browser" });
    expect(await screen.findByRole("alert")).toHaveTextContent("Desktop offline");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mocks.dock).toHaveBeenCalledTimes(2);
    expect(mocks.dock).toHaveBeenLastCalledWith("ws-1");
    expect(screen.getByTestId("browser-pane-connecting")).toBeVisible();
  });

  it("uses a picker with both open and available tools", () => {
    useUIStore.getState().setRightPanelTab("ws-1", "files");
    renderDeck();
    const picker = screen.getByRole("combobox", { name: "Open tool or file" });
    expect(picker).toHaveValue("files");
    expect(screen.queryByTestId("right-panel-tabs-header")).toBeNull();
    fireEvent.change(picker, { target: { value: RIGHT_PANEL_EMPTY } });
    expect(useUIStore.getState().getRightPanelTab("ws-1")).toBe(RIGHT_PANEL_EMPTY);
    cleanup();
    renderDeck({ activeTab: RIGHT_PANEL_EMPTY });
    expect(screen.getByTestId("right-panel-picker-files")).toBeInTheDocument();
    expect(screen.getByTestId("right-panel-picker-tasks")).toBeInTheDocument();
    expect(screen.getByTestId("right-panel-picker-subagents")).toBeInTheDocument();
  });

  it("honors an explicit request for Tasks even before a task exists", () => {
    useUIStore.getState().setRightPanelTab("ws-1", "tasks");
    renderDeck({ activeTab: "tasks" });
    expect(screen.getByText("No tasks in this thread yet.")).toBeVisible();
    expect(screen.queryByTestId("file-tree-panel")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close this view" }));
    expect(useUIStore.getState().getRightPanelTab("ws-1")).toBeNull();
  });

  it("opens a full diff, keeping Changes mounted so the commit editor survives Back", () => {
    const workspace = makeWorkspace();
    function ActiveTool() {
      const tab = useUIStore((state) => state.rightPanelTabs[workspace.workspace_id]);
      return tab && <RightPanel workspace={workspace} activeTab={tab} />;
    }
    useUIStore.getState().setRightPanelTab("ws-1", "changes");
    render(<TooltipProvider><ActiveTool /></TooltipProvider>);
    const changes = screen.getByTestId("changes-panel");
    fireEvent.click(screen.getByRole("button", { name: "pick src/a.ts" }));
    expect(useUIStore.getState().getRightPanelTab("ws-1")).toBe("diff");
    expect(changes).not.toBeVisible();
    expect(screen.getByTestId("diff-pane-stub")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close this view" }));
    expect(useUIStore.getState().getRightPanelTab("ws-1")).toBe("changes");
    expect(screen.getByTestId("changes-panel")).toBe(changes);
    expect(changes).toBeVisible();
  });
});

// The tab row used to reserve a blank `mt-10` strip for the floating
// titlebar and start below it: a 40px empty header over the panel, with the
// panel toggle stranded at its far left. The row now *is* that band — 40px
// tall, flush with the window's top edge, padded only on the right for the
// fixed cluster and the native window buttons above it.
describe("RightPanel titlebar band", () => {
  it("renders the tab row as the window band, with no blank strip above it", () => {
    renderDeck();
    const header = screen.getByTestId("right-panel-tabs-header");
    expect(header).not.toHaveClass("mt-10");
    expect(header).toHaveClass("h-10");
    expect(header).toHaveAttribute("data-in-titlebar", "true");
    // Clears the fixed cluster (monitor, details, expand, panel: 124 + 4)
    // and the window buttons (100 + 2).
    expect(header.style.paddingRight).toBe("230px");
  });

  // The titlebar is frameless: no cluster paints a surface of its own, and
  // the sidebar / workspace / panel all reach the physical top edge. A
  // `bg-card` fill here drew a lighter grey slab across the panel's half of
  // the band, with a visible seam where the workspace's half ended.
  it.each([true, false])(
    "paints no surface, draws no rule and no status strip (overlay titlebar: %s)",
    (overlay) => {
      mocks.titlebarOverlay = overlay;
      renderDeck();
      const header = screen.getByTestId("right-panel-tabs-header");
      expect(header).toHaveClass("bg-transparent");
      expect(header).not.toHaveClass("bg-card");
      // Space and type separate the row from the pane, not a hairline.
      expect(header).not.toHaveClass("border-b");
      // The panel is one surface from the tab row down.
      expect(screen.queryByTestId("right-panel-status-foot")).toBeNull();
    },
  );

  // The web client renders no window controls, so the reserve shrinks to the
  // cluster alone. Safe only because the overlay also drops its drag layer
  // there — see the `titlebar-drag-layer` coverage in `title-bar.test.tsx`.
  it("reserves only the cluster on the web client, which has no window buttons", () => {
    mocks.remote = true;
    renderDeck();
    expect(
      screen.getByTestId("right-panel-tabs-header").style.paddingRight,
    ).toBe("134px");
  });

  // With the GUI flag off the in-flow legacy `h-9` bar already occupies the
  // top of the window, so the panel's row is an ordinary 36px strip below it
  // and keeps the panel controls it can't delegate to a cluster that isn't
  // rendered.
  it("stays an ordinary 36px row under the in-flow legacy bar", () => {
    mocks.titlebarOverlay = false;
    renderDeck();
    const header = screen.getByTestId("right-panel-tabs-header");
    expect(header).toHaveClass("h-9");
    expect(header).not.toHaveAttribute("data-in-titlebar");
    expect(header.style.paddingRight).toBe("");
    expect(
      header.contains(screen.getByRole("button", { name: "Close panel" })),
    ).toBe(true);
  });

  // The titlebar's own drag layer stops at the panel's left edge so it can't
  // swallow these tabs, which makes the gap after them the panel's only
  // window-drag surface.
  it("keeps a drag surface in the row on desktop and drops it on the web", () => {
    renderDeck();
    expect(screen.getByTestId("right-panel-drag-gap")).toHaveAttribute(
      "data-tauri-drag-region",
    );
    cleanup();
    mocks.remote = true;
    renderDeck();
    expect(screen.getByTestId("right-panel-drag-gap")).not.toHaveAttribute(
      "data-tauri-drag-region",
    );
  });
});

describe("RightPanel file copy", () => {
  function openDocument(path: string) {
    const pane = docPaneId(path);
    useUIStore.setState({
      rightPanelPanes: { "ws-1": [...DEFAULT_RIGHT_PANEL_PANES, pane] },
      rightPanelTabs: { "ws-1": pane },
    });
    return renderDeck({ activeTab: pane });
  }

  afterEach(() => vi.restoreAllMocks());

  it("copies unsaved text from the active desktop editor", async () => {
    const read = vi.spyOn(commands, "readFile").mockResolvedValue("original");
    const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(true);
    openDocument("/p/notes.txt");
    const view = EditorView.findFromDOM(await screen.findByText("original"));
    if (!view) throw new Error("Expected a mounted editor");
    act(() => view.dispatch({ changes: { from: 0, insert: "unsaved " } }));

    fireEvent.click(screen.getByRole("button", { name: "Copy file" }));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeVisible();
    expect(copy).toHaveBeenCalledWith("unsaved original");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("only asks to wait while the file read is pending", async () => {
    let resolve!: (value: string) => void;
    const promise = new Promise<string>((done) => { resolve = done; });
    vi.spyOn(commands, "readFile").mockReturnValue(promise);
    const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(true);
    const error = vi.spyOn(toast, "error").mockReturnValue("copy-feedback");
    openDocument("/p/loading.txt");
    const button = screen.getByRole("button", { name: "Copy file" });
    fireEvent.click(button);
    expect(error).toHaveBeenCalledWith("Wait for the file to load before copying.");
    expect(copy).not.toHaveBeenCalled();
    await act(async () => resolve(""));
    await act(async () => fireEvent.click(button));
    expect(copy).toHaveBeenCalledWith("");
  });

  it.each([
    ["/p/archive.zip", "Binary file — cannot edit"],
    ["/p/missing.txt", "File missing"],
  ])("does not suggest waiting when %s cannot be loaded as text", async (path, message) => {
    vi.spyOn(commands, "readFile").mockRejectedValue(message);
    const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(true);
    const error = vi.spyOn(toast, "error").mockReturnValue("copy-feedback");
    openDocument(path);
    await screen.findByText(message);
    fireEvent.click(screen.getByRole("button", { name: "Copy file" }));
    expect(error).toHaveBeenCalledWith("This file can’t be copied as text.");
    expect(copy).not.toHaveBeenCalled();
  });
});

describe("RightPanel deck", () => {
  it("opens with the default deck: one tab row and no status strip", () => {
    renderDeck();
    expect(screen.getByTestId("changes-tab")).toBeInTheDocument();
    expect(screen.getByTestId("review-tab")).toBeInTheDocument();
    // One tab row for the whole deck, not one per pane, and no breadcrumb.
    expect(screen.getAllByTestId("right-panel-tabs-header")).toHaveLength(1);
    expect(screen.queryByTestId("right-panel-crumb")).toBeNull();
    expect(screen.queryByTestId("right-panel-status-foot")).toBeNull();
  });

  // The tab row holds tabs; the active pane's controls sit in that pane's
  // own bar under it, so they never have to fold away to fit beside tabs.
  it("renders the active pane's actions in its bar under the tab row", () => {
    renderDeck({ activeTab: "files" });
    const row = screen.getByTestId("right-panel-tabs-header");
    const bar = screen.getByTestId("right-panel-pane-bar");
    expect(bar.contains(screen.getByTestId("files-refresh"))).toBe(true);
    expect(bar.contains(screen.getByTestId("files-hidden-toggle"))).toBe(true);
    expect(row.contains(screen.getByTestId("files-refresh"))).toBe(false);
    // Files leads its bar with the file search, which opens the dialog.
    expect(bar).toContainElement(screen.getByTestId("files-search"));
    // The panel-level controls are *not* here in GUI chrome — they belong to
    // the titlebar's fixed cluster, which is what stops them sliding across
    // the window every time the panel opens.
    expect(screen.queryByRole("button", { name: "Close panel" })).toBeNull();
    // Nothing repeats the workspace name next to the pane name.
    expect(row).not.toHaveTextContent("demo ›");
  });

  // Actions swap in place, so the slot has to belong to the active pane and
  // nobody else — a stale Refresh from the tree while Changes is on screen
  // is exactly the confusion the merge was meant to remove.
  it("swaps the action slot when the active pane changes", () => {
    const workspace = makeWorkspace({ git_additions: 130, git_deletions: 12 });
    const view = renderDeck({ workspace, activeTab: "files" });
    expect(screen.getByTestId("files-refresh")).toBeInTheDocument();
    expect(screen.queryByTestId("changes-filter")).toBeNull();

    view.rerender(
      <TooltipProvider>
        <RightPanel workspace={workspace} activeTab="changes" />
      </TooltipProvider>,
    );

    expect(screen.queryByTestId("files-refresh")).toBeNull();
    // Changes draws its own summary bar, which carries the deck's controls
    // beside the +N/−N totals.
    const summary = screen.getByTestId("changes-summary");
    expect(summary.contains(screen.getByTestId("changes-filter"))).toBe(true);
    expect(summary.contains(screen.getByTestId("changes-refresh"))).toBe(true);
    expect(screen.queryByTestId("right-panel-pane-bar")).toBeNull();
  });

  // Picking a file in Changes shows its diff inline under the list and
  // keeps the person on the Changes pane; the diff can still be handed to
  // a main-area tab.
  it("shows the picked file's diff inline in Changes and can open it as a tab", async () => {
    const user = userEvent.setup();
    renderDeck({ activeTab: "changes" });
    await user.click(screen.getByRole("button", { name: "pick src/a.ts" }));
    const selected = screen.getByTestId("changes-selected");
    expect(selected).toHaveAttribute("data-path", "src/a.ts");
    expect(selected).toHaveAttribute("data-staged", "false");
    expect(within(selected).getByTestId("diff-pane-stub")).toBeInTheDocument();
    expect(useUIStore.getState().rightPanelTabs["ws-1"] ?? "changes").toBe("changes");
    expect(screen.queryByTestId("diff-tab")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Open in a tab" }));
    expect(mocks.createTab).toHaveBeenCalledWith("ws-1", "diff");
  });

  it("keeps video previews free of text-editor actions", () => {
    const videoPane = docPaneId("/p/artifacts/scroll-performance-after.mp4");
    useUIStore.setState({
      rightPanelPanes: {
        "ws-1": [...DEFAULT_RIGHT_PANEL_PANES, videoPane],
      },
      rightPanelTabs: { "ws-1": videoPane },
    });

    renderDeck({ activeTab: videoPane });

    expect(screen.getByTestId("video-viewer")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "File explorer" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Disable soft wrap" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy file" })).toBeNull();
  });

  // Tabs carry their state as a fill, not a box. A border on the active tab
  // was the single heaviest thing in the panel.
  it("keeps the tabs light — filled active tab, muted inactive, no border", () => {
    renderDeck({ activeTab: "files" });
    const changes = screen.getByTestId("changes-tab");
    expect(changes).toHaveAttribute("data-state", "inactive");
    expect(changes.className).not.toMatch(/(^|\s)border/);
    expect(screen.getByTestId("review-tab").className).not.toMatch(
      /(^|\s)(border|shadow)/,
    );
  });

  it("closes a core pane and offers it again from the + menu", async () => {
    const user = userEvent.setup();
    renderDeck();
    await user.click(screen.getByRole("button", { name: "Close Changes" }));

    expect(screen.queryByTestId("changes-tab")).toBeNull();
    expect(useUIStore.getState().rightPanelPanes["ws-1"]).not.toContain("changes");

    await user.click(screen.getByTestId("right-panel-add-pane"));
    await user.click(await screen.findByRole("menuitem", { name: "Changes" }));
    expect(screen.getByTestId("changes-tab")).toBeInTheDocument();
  });

  it("drops the editor buffer when the user closes a document in the deck", async () => {
    const filePath = "/p/example.txt";
    const tabId = docEditorTabId("ws-1", filePath);
    useEditorStore.getState().initTab(tabId, { filePath });
    useUIStore.setState({
      rightPanelPanes: { "ws-1": [...DEFAULT_RIGHT_PANEL_PANES, docPaneId(filePath)] },
    });
    renderDeck();

    await userEvent.setup().click(screen.getByRole("button", { name: "Close example.txt" }));
    expect(useEditorStore.getState().getTab(tabId)).toBeUndefined();
  });

  function beginDocumentSave() {
    const filePath = "/p/saving.txt";
    const paneId = docPaneId(filePath);
    const tabId = docEditorTabId("ws-1", filePath);
    const editor = useEditorStore.getState();
    editor.initTab(tabId, { filePath });
    editor.setDirty(tabId, true);
    useUIStore.getState().addRightPanelPane("ws-1", paneId);
    return { paneId, tabId, editor, save: editor.beginSave(tabId, "first edit") };
  }

  it("keeps a closing document in the deck until its last queued save finishes", async () => {
    const { paneId, tabId, editor, save } = beginDocumentSave();
    editor.getTab(tabId)!.pendingSave!.draft = "latest edit";
    const latest = editor.beginSave(tabId, "latest edit");
    renderDeck();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Close saving.txt" }));
    await act(async () => { save.finish("first edit"); });
    expect(useUIStore.getState().getRightPanelPanes("ws-1")).toContain(paneId);
    expect(latest.ownsTab()).toBe(true);

    await user.click(screen.getByRole("button", { name: "Changes" }));
    await act(async () => { latest.finish("latest edit"); });
    expect(useUIStore.getState().getRightPanelPanes("ws-1")).not.toContain(paneId);
    expect(editor.getTab(tabId)).toBeUndefined();
    expect(useUIStore.getState().getRightPanelTab("ws-1")).toBe("changes");
  });

  it("closes the other requested tabs and keeps the document when a save fails", async () => {
    const { paneId, tabId, editor, save } = beginDocumentSave();
    const error = vi.spyOn(toast, "error").mockReturnValue("save-feedback");
    renderDeck();
    try {
      fireEvent.contextMenu(screen.getByRole("button", { name: "Files" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Close tabs to the right" }));
      expect(useUIStore.getState().getRightPanelPanes("ws-1")).toEqual(["files", paneId]);
      await act(async () => { save.finish(); });
      expect(editor.getTab(tabId)?.suspendedDraft).toBe("first edit");
      expect(screen.getByRole("button", { name: "Close saving.txt" })).toBeInTheDocument();
      expect(error).toHaveBeenCalledWith(expect.stringContaining("saving.txt"));
    } finally {
      error.mockRestore();
    }
  });

  it("leaves a replacement document open when an earlier close resumes", async () => {
    const { paneId, tabId, editor, save } = beginDocumentSave();
    renderDeck();
    await userEvent.click(screen.getByRole("button", { name: "Close saving.txt" }));
    await act(async () => {
      save.finish("first edit");
      await Promise.resolve();
      editor.removeTab(tabId);
      editor.initTab(tabId, { filePath: "/p/saving.txt" });
    });
    expect(editor.getTab(tabId)?.baselineContent).toBe("");
    expect(useUIStore.getState().getRightPanelPanes("ws-1")).toContain(paneId);
  });

  // Closing the pane you're looking at must land somewhere, not on a blank
  // body — the neighbour takes focus.
  it("hands focus to a neighbour when the active pane is closed", async () => {
    const user = userEvent.setup();
    renderDeck({ activeTab: "files" });
    await user.click(screen.getByRole("button", { name: "Close Files" }));
    expect(useUIStore.getState().rightPanelTabs["ws-1"]).toBe("changes");
  });

  // `null` has always meant "panel collapsed"; the last close keeps that
  // contract instead of leaving an empty strip stranded on screen.
  // Closing a tab and dismissing the column it lives in are different
  // requests. The last close lands on the surface picker; the titlebar's
  // panel toggle is still the way to collapse the panel entirely.
  it("lands on the surface picker when the last pane is closed", async () => {
    const user = userEvent.setup();
    useUIStore.setState({ rightPanelPanes: { "ws-1": ["files"] } });
    renderDeck({ activeTab: "files" });
    await user.click(screen.getByRole("button", { name: "Close Files" }));
    expect(useUIStore.getState().rightPanelTabs["ws-1"]).toBe(RIGHT_PANEL_EMPTY);
  });

  it("offers every openable surface as a row when the deck is empty", async () => {
    const user = userEvent.setup();
    useUIStore.setState({ rightPanelPanes: { "ws-1": [] } });
    renderDeck({ activeTab: RIGHT_PANEL_EMPTY });

    const picker = screen.getByTestId("right-panel-picker");
    expect(picker).toHaveTextContent("Open a surface");
    // Each row carries its one-line description from the registry.
    expect(screen.getByTestId("right-panel-picker-files")).toHaveTextContent(
      "Browse and read the workspace tree.",
    );

    await user.click(screen.getByTestId("right-panel-picker-changes"));
    expect(useUIStore.getState().rightPanelTabs["ws-1"]).toBe("changes");
    expect(useUIStore.getState().getRightPanelPanes("ws-1")).toContain("changes");
  });

  it("closes the other tabs from a tab's context menu and lands on it", async () => {
    const user = userEvent.setup();
    useUIStore.setState({
      rightPanelPanes: { "ws-1": ["files", "changes", "review"] },
    });
    renderDeck({ activeTab: "files" });

    fireEvent.contextMenu(screen.getByRole("button", { name: "Changes" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Close other tabs" }),
    );
    expect(useUIStore.getState().getRightPanelPanes("ws-1")).toEqual(["changes"]);
    expect(useUIStore.getState().rightPanelTabs["ws-1"]).toBe("changes");
  });

  it("closes the tabs to the right from a tab's context menu", async () => {
    const user = userEvent.setup();
    useUIStore.setState({
      rightPanelPanes: { "ws-1": ["files", "changes", "review"] },
    });
    renderDeck({ activeTab: "review" });

    fireEvent.contextMenu(screen.getByRole("button", { name: "Files" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Close tabs to the right" }),
    );
    expect(useUIStore.getState().getRightPanelPanes("ws-1")).toEqual(["files"]);
    expect(useUIStore.getState().rightPanelTabs["ws-1"]).toBe("files");
  });

  it("offers no tabs to the right of the last tab, and closes just that one", async () => {
    const user = userEvent.setup();
    useUIStore.setState({ rightPanelPanes: { "ws-1": ["files", "changes"] } });
    renderDeck({ activeTab: "files" });

    fireEvent.contextMenu(screen.getByRole("button", { name: "Changes" }));
    expect(
      await screen.findByRole("menuitem", { name: "Close tabs to the right" }),
    ).toHaveAttribute("data-disabled");
    await user.click(screen.getByRole("menuitem", { name: "Close tab" }));
    expect(useUIStore.getState().getRightPanelPanes("ws-1")).toEqual(["files"]);
  });

  it("closes every tab from the context menu and lands on the picker", async () => {
    const user = userEvent.setup();
    useUIStore.setState({ rightPanelPanes: { "ws-1": ["files", "changes"] } });
    renderDeck({ activeTab: "changes" });

    fireEvent.contextMenu(screen.getByRole("button", { name: "Files" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Close all tabs" }),
    );
    expect(useUIStore.getState().getRightPanelPanes("ws-1")).toEqual([]);
    expect(useUIStore.getState().rightPanelTabs["ws-1"]).toBe(RIGHT_PANEL_EMPTY);
  });

  // Terminal is a *workspace* pane, so its card must route to the same
  // backend action the `+` menu's Terminal item uses rather than inventing a
  // deck pane that doesn't exist.
  it("routes the picker's Terminal card to a real workspace terminal", async () => {
    const user = userEvent.setup();
    useUIStore.setState({ rightPanelPanes: { "ws-1": [] } });
    renderDeck({ activeTab: RIGHT_PANEL_EMPTY });

    await user.click(screen.getByTestId("right-panel-picker-terminal"));
    expect(mocks.createTab).toHaveBeenCalledWith("ws-1", "terminal");
    expect(useUIStore.getState().getRightPanelPanes("ws-1")).toEqual([]);
  });

  it("routes the + menu's Open file… to the file-search dialog, targeted at the deck", async () => {
    const user = userEvent.setup();
    renderDeck();
    await user.click(screen.getByTestId("right-panel-add-pane"));
    await user.click(await screen.findByRole("menuitem", { name: /Open file/ }));
    expect(useUIStore.getState().showFileSearch).toBe(true);
    expect(useUIStore.getState().fileSearchTarget).toBe("right-panel");
  });

});

describe("RightPanel Tasks pane", () => {
  it("is absent until the focused chat has tasks", () => {
    renderDeck();
    expect(screen.queryByTestId("tasks-tab")).toBeNull();
  });

  it("auto-opens with a progress badge and renders the task body", () => {
    mocks.tasks = {
      tasks: [
        { task_id: "1", title: "Done", status: "completed", blocked_by: [] },
        { task_id: "2", title: "Working", status: "in_progress", blocked_by: [] },
      ],
    };
    renderDeck({ activeTab: "tasks" });
    expect(screen.getByTestId("tasks-tab")).toHaveTextContent("1/2");
    expect(screen.getByTestId("tasks-panel")).toBeInTheDocument();
  });

  // The strip's live affordance is the badge, not a blinking dot: the
  // count is tinted with the theme accent while the pane is the one
  // you're looking at. Nothing in the strip animates any more.
  // The accent means "needs you" and nothing else, so a progress count
  // stays in quiet ink whether or not its pane is in front.
  it("draws the tasks badge in quiet ink, active or not, with nothing blinking", () => {
    mocks.tasks = {
      tasks: [{ task_id: "1", title: "Working", status: "in_progress", blocked_by: [] }],
    };
    const { rerender } = renderDeck({ activeTab: "tasks" });
    const badge = () =>
      screen.getByTestId("tasks-tab").querySelector("[data-tab-badge]");
    expect(badge()).toHaveTextContent("0/1");
    expect(badge()).toHaveClass("text-subtle-foreground");

    rerender(
      <TooltipProvider>
        <RightPanel workspace={makeWorkspace()} activeTab="files" />
      </TooltipProvider>,
    );
    expect(badge()).toHaveClass("text-subtle-foreground");
    expect(
      screen.getByTestId("right-panel-tabs-header").querySelector(".cm-blink"),
    ).toBeNull();
  });

  // The tasks pane's Copy button sits in the task list's own status row,
  // without the old "updates live" caption, so the pane needs no bar.
  it("puts the tasks pane's Copy action in its status row, without the caption", () => {
    mocks.tasks = {
      tasks: [{ task_id: "1", title: "Working", status: "in_progress", blocked_by: [] }],
    };
    renderDeck({ activeTab: "tasks" });
    const panel = screen.getByTestId("tasks-panel");
    expect(panel.contains(screen.getByTestId("tasks-copy"))).toBe(true);
    expect(screen.queryByTestId("right-panel-pane-bar")).toBeNull();
    expect(panel).not.toHaveTextContent("updates live");
    expect(screen.queryByTestId("right-panel-status-foot")).toBeNull();
  });
});

describe("RightPanel Orchestration pane", () => {
  // The in-thread approval card owns the pending_approval state; the panel
  // only appears once the run is approved.
  it.each([
    ["has no workflow run", null],
    ["has a run pending approval", "pending_approval"],
  ] as const)("hides the Orchestration pane when the workspace %s", (_label, status) => {
    mocks.workflow = status
      ? { run: makeRun({ status, approvalRequestId: "req-1" }), threadId: "thread-1" }
      : { run: null, threadId: null };
    renderDeck();
    expect(screen.queryByTestId("orchestration-tab")).toBeNull();
  });

  it("auto-opens the Orchestration pane once a run is approved, with its body", () => {
    mocks.workflow = { run: makeRun({ status: "running" }), threadId: "thread-1" };
    renderDeck({ activeTab: "orchestration" });
    expect(screen.getByTestId("orchestration-tab")).toBeInTheDocument();
    expect(screen.getByTestId("orchestration-panel-stub")).toBeInTheDocument();
  });

  // Once closed, an availability-gated pane must stay closed — otherwise
  // the auto-open effect would put it straight back on the next render.
  it("does not re-open a conditional pane the user closed", async () => {
    const user = userEvent.setup();
    mocks.workflow = { run: makeRun({ status: "running" }), threadId: "thread-1" };
    renderDeck();
    await user.click(screen.getByRole("button", { name: "Close Orchestration" }));
    expect(screen.queryByTestId("orchestration-tab")).toBeNull();
  });
});

// The browser is a deck pane now, not a jump-out that splits the main area.
// What makes it correct is identity: the pane must mount against the
// workspace's ONE agent browser session (`cli_session_name` — the daemon key
// every `codemux browser` call resolves to), never a browser of its own.
describe("RightPanel browser pane", () => {
  it("offers Browser in the + menu and docks the workspace session on open", async () => {
    seedBrowserSession(makeBrowserSession());
    renderDeck();

    await userEvent.click(screen.getByTestId("right-panel-add-pane"));
    await userEvent.click(screen.getByRole("menuitem", { name: "Browser" }));

    expect(useUIStore.getState().getRightPanelTab("ws-1")).toBe("browser");
    expect(mocks.dock).toHaveBeenCalledWith("ws-1");
  });

  it("mounts the pane against the session's cli_session_name once docked", () => {
    seedBrowserSession(makeBrowserSession({ right_panel_docked: true }));
    openBrowserPane();
    renderDeck({ activeTab: "browser" });

    const stub = screen.getByTestId("browser-pane-stub");
    expect(stub).toHaveAttribute("data-browser-id", "ws-demo-abc123");
    expect(stub).toHaveAttribute("data-workspace-id", "ws-1");
    // The pane's bar carries the address (scheme stripped) and the
    // back/forward/reload controls; the tab row carries neither.
    const row = screen.getByTestId("right-panel-tabs-header");
    const bar = screen.getByTestId("right-panel-pane-bar");
    expect(bar.contains(screen.getByTestId("browser-pane-reload"))).toBe(true);
    expect(row.contains(screen.getByTestId("browser-pane-reload"))).toBe(false);
    expect(screen.getByTestId("browser-pane-url")).toHaveTextContent(
      "example.com/docs",
    );
    expect(row).not.toHaveTextContent("example.com/docs");
  });

  it("waits for the backend rather than guessing a session name", () => {
    seedBrowserSession(makeBrowserSession({ right_panel_docked: false }));
    openBrowserPane();
    renderDeck({ activeTab: "browser" });

    expect(screen.getByTestId("browser-pane-connecting")).toBeInTheDocument();
    expect(screen.queryByTestId("browser-pane-stub")).not.toBeInTheDocument();
  });

  it("undocks as an explicit dismissal when the tab is closed", async () => {
    seedBrowserSession(makeBrowserSession({ right_panel_docked: true }));
    openBrowserPane();
    renderDeck({ activeTab: "browser" });

    await userEvent.click(screen.getByRole("button", { name: "Close Browser" }));

    expect(mocks.undock).toHaveBeenCalledWith("ws-1", true);
    expect(useUIStore.getState().getRightPanelPanes("ws-1")).not.toContain(
      "browser",
    );
  });

  // A collapsed panel is not a surface — leaving the session docked would
  // hide the browser from the agent's pane gate AND from the background chip.
  // Legacy chrome keeps this button in the panel's own row; in GUI chrome the
  // titlebar cluster owns it and carries the same rule (see
  // `title-bar.test.tsx`).
  it("undocks without dismissing when the whole panel is collapsed", async () => {
    mocks.titlebarOverlay = false;
    seedBrowserSession(makeBrowserSession({ right_panel_docked: true }));
    openBrowserPane();
    renderDeck({ activeTab: "browser" });

    await userEvent.click(screen.getByRole("button", { name: "Close panel" }));

    expect(mocks.undock).toHaveBeenCalledWith("ws-1", false);
    // The tab is still in the deck, so re-opening the panel brings it back.
    expect(useUIStore.getState().getRightPanelPanes("ws-1")).toContain("browser");
  });

  // Docking is a round trip (it allocates a port). Anything the user does to
  // the deck while it is in flight lands on a session that isn't docked yet,
  // so their undock no-ops on the backend — and the dock's reply would then
  // mark the session surfaced with nothing hosting it.
  describe("dock/close race", () => {
    /** Start a dock the test can resolve by hand. */
    function deferDock() {
      let resolve = () => {};
      mocks.dock.mockReturnValueOnce(
        new Promise<void>((r) => {
          resolve = () => r();
        }),
      );
      return () => resolve();
    }

    it("hands the session back when the panel collapses mid-dock", async () => {
      // Legacy chrome keeps the collapse button inside the panel's own row.
      mocks.titlebarOverlay = false;
      seedBrowserSession(makeBrowserSession({ right_panel_docked: false }));
      openBrowserPane();
      const finishDock = deferDock();
      renderDeck({ activeTab: "browser" });
      expect(mocks.dock).toHaveBeenCalledWith("ws-1");

      await userEvent.click(screen.getByRole("button", { name: "Close panel" }));
      // Nothing was sent: the session isn't docked yet, so the collapse had
      // no browser to release. This is the window the fix closes.
      expect(mocks.undock).not.toHaveBeenCalled();

      finishDock();
      await vi.waitFor(() => {
        expect(mocks.undock).toHaveBeenCalledWith("ws-1", false);
      });
    });

    it("hands the session back when the tab is closed mid-dock", async () => {
      seedBrowserSession(makeBrowserSession({ right_panel_docked: false }));
      openBrowserPane();
      const finishDock = deferDock();
      renderDeck({ activeTab: "browser" });

      await userEvent.click(
        screen.getByRole("button", { name: "Close Browser" }),
      );
      // The user's own undock reached the backend first and no-opped there.
      expect(mocks.undock).toHaveBeenCalledWith("ws-1", true);
      mocks.undock.mockClear();

      finishDock();
      // Closing the tab is an explicit dismissal, so the repair carries it.
      await vi.waitFor(() => {
        expect(mocks.undock).toHaveBeenCalledWith("ws-1", true);
      });
    });

    it("keeps the session when the deck is still hosting it", async () => {
      seedBrowserSession(makeBrowserSession({ right_panel_docked: false }));
      openBrowserPane();
      const finishDock = deferDock();
      renderDeck({ activeTab: "browser" });

      finishDock();
      await vi.waitFor(() => expect(mocks.dock).toHaveBeenCalledTimes(1));
      expect(mocks.undock).not.toHaveBeenCalled();
    });
  });

  it("yields its tab when the session moves into a main-area pane", async () => {
    seedBrowserSession(makeBrowserSession({ right_panel_docked: true }));
    openBrowserPane();
    const view = renderDeck({ activeTab: "browser" });
    expect(screen.getByTestId("browser-pane-stub")).toBeInTheDocument();

    // Someone opened a browser from the workspace tab strip, which
    // re-attaches this session to a pane-tree node. One session, one
    // surface — the deck must let go rather than mirror it.
    seedBrowserSession(
      makeBrowserSession({ right_panel_docked: false, pane_id: "pane-9" }),
    );
    view.rerender(
      <TooltipProvider>
        <RightPanel workspace={makeWorkspace()} activeTab="browser" />
      </TooltipProvider>,
    );

    await vi.waitFor(() => {
      expect(useUIStore.getState().getRightPanelPanes("ws-1")).not.toContain(
        "browser",
      );
    });
    // Crucially it did NOT re-dock and fight the pane for the session.
    expect(mocks.dock).not.toHaveBeenCalled();
  });

  // The panel is one un-keyed component instance that every workspace flows
  // through, so "the deck has held this session" has to be recorded per
  // workspace. Sharing one boolean let workspace A's answer decide workspace
  // B's branch on a switch — and close B's Browser tab.
  it("does not carry one workspace's browser state into the next", async () => {
    seedBrowserSession(makeBrowserSession({ right_panel_docked: true }));
    openBrowserPane();
    const view = renderDeck({ activeTab: "browser" });
    expect(screen.getByTestId("browser-pane-stub")).toBeInTheDocument();
    mocks.dock.mockClear();

    // Switch to a workspace whose deck also has the Browser tab open, but
    // whose session currently sits in a main-area pane.
    useUIStore.setState({
      rightPanelPanes: {
        "ws-1": [...DEFAULT_RIGHT_PANEL_PANES, "browser"],
        "ws-2": [...DEFAULT_RIGHT_PANEL_PANES, "browser"],
      },
      rightPanelTabs: { "ws-1": "browser", "ws-2": "browser" },
    });
    seedBrowserSession(
      makeBrowserSession({
        workspace_id: "ws-2",
        right_panel_docked: false,
        pane_id: "pane-9",
      }),
    );
    view.rerender(
      <TooltipProvider>
        <RightPanel
          workspace={makeWorkspace({ workspace_id: "ws-2" })}
          activeTab="browser"
        />
      </TooltipProvider>,
    );

    // ws-2 gets the first-open treatment — dock, which adopts the existing
    // main-area pane — instead of inheriting ws-1's "we already held it" and
    // closing a tab ws-2 never yielded.
    await vi.waitFor(() => expect(mocks.dock).toHaveBeenCalledWith("ws-2"));
    expect(useUIStore.getState().getRightPanelPanes("ws-2")).toContain(
      "browser",
    );
  });
});


describe("RightPanel while the chat streams", () => {
  afterEach(() => {
    useAgentChatStore.setState({ threads: {} });
  });

  it("shows a native subagent as its own tab and routes Open parent back to the chat", () => {
    const threadId = "thread-1";
    const store = useAgentChatStore.getState();
    store.ensureThread(threadId);
    store.applyEvent(threadId, {
      type: "subagent_updated", thread_id: threadId,
      subagent: {
        subagent_id: "native-review", name: "Review", status: "completed", total_tokens: 5400,
      },
    });
    const pane = "subagent:thread-1:native-review";
    useUIStore.getState().setRightPanelTab("ws-1", pane);
    renderDeck({ activeTab: pane });
    expect(screen.getByTestId("subagent-view-tab")).toHaveTextContent("Review");
    expect(screen.getByTestId("subagent-view")).toHaveTextContent("5.4K tokens");
    fireEvent.click(screen.getByRole("button", { name: "Open parent" }));
    expect(useUIStore.getState().subagentEnterRequest).toMatchObject({
      threadId, subagentId: null, childId: "native-review",
    });
    useUIStore.getState().clearSubagentEnterRequest();
  });

  it("reuses the subagent tab in each workspace and removes older saved tabs", () => {
    useUIStore.setState({
      rightPanelPanes: {
        "ws-1": ["files", "subagent:old:first", "review", "subagent:old:second"],
        "ws-2": ["subagent:other:child"],
      },
    });

    openSubagent("ws-1", "thread-1", "first", false);
    openSubagent("ws-1", "thread-2", "latest", false);
    const ui = useUIStore.getState();
    expect(ui.getRightPanelTab("ws-1")).toBe("subagent:thread-2:latest");
    expect(ui.getRightPanelPanes("ws-1")).toEqual(["files", "subagent:thread-2:latest", "review"]);
    expect(ui.getRightPanelPanes("ws-2")).toEqual(["subagent:other:child"]);
  });

  // The token total moved to the workspace details card; the deck keeps no
  // copy of it, and a provider switch still drops the old provider's total
  // from the thread it reads.
  it.each(["live", "replay"])("drops the old provider's lifetime total on a %s switch to Antigravity", (mode) => {
    const id = "thread-1";
    const events: ProviderRuntimeEvent[] = [
      { type: "context_usage_updated", thread_id: id, usage: { used_tokens: 5_000, total_processed_tokens: 40_000 } },
      // Startup publishes before the switch divider.
      { type: "context_usage_updated", thread_id: id, usage: { provider: "antigravity", used_tokens: 9_000 } },
      {
        type: "provider_switched", thread_id: id, from_provider: "claude",
        to_provider: "antigravity", handoff_kind: "direct",
      },
    ];
    const store = useAgentChatStore.getState();
    store.ensureThread(id);
    if (mode === "live") {
      store.applyEvent(id, events[0]);
      const view = renderDeck();
      mocks.tasksProvider = "antigravity";
      view.rerender(
        <TooltipProvider>
          <RightPanel workspace={makeWorkspace()} activeTab="files" />
        </TooltipProvider>,
      );
      act(() => store.applyEvents(id, events.slice(1)));
    } else {
      mocks.tasksProvider = "antigravity";
      store.hydrateThread(id, events.map((event, index) => ({ id: index + 1, payload: JSON.stringify(event) })));
      renderDeck();
    }
    expect(screen.queryByTestId("right-panel-token-total")).not.toBeInTheDocument();
    expect(screen.queryByTestId("right-panel-status-foot")).not.toBeInTheDocument();
    expect(useAgentChatStore.getState().threads[id]?.contextUsage).toMatchObject({
      provider: "antigravity", used_tokens: 9_000, total_processed_tokens: null,
    });
  });

  function streamReply(text: string) {
    useAgentChatStore.getState().ensureThread("thread-1");
    useAgentChatStore.setState((s) => ({
      threads: {
        ...s.threads,
        "thread-1": {
          ...s.threads["thread-1"],
          messages: [
            {
              kind: "assistant_message",
              id: "a-1",
              seq: 1,
              turn_id: "turn-1",
              text,
              streaming: true,
            },
          ],
        },
      },
    }) as never);
  }

  it("does not redraw the open pane for each streamed batch", () => {
    renderDeck({ activeTab: "files" });
    expect(screen.getByTestId("file-tree-panel")).toBeInTheDocument();
    const rendersBefore = mocks.fileTreeRenders;

    for (const text of ["H", "He", "Hel", "Hell", "Hello"]) {
      act(() => streamReply(text));
    }

    expect(mocks.fileTreeRenders).toBe(rendersBefore);
  });
});
