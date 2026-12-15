/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const workflowMocks = vi.hoisted(() => ({ launch: vi.fn(), available: true }));
const sideChatMocks = vi.hoisted(() => ({ start: vi.fn(), setRightPanelTab: vi.fn() }));
vi.mock("@/lib/agent-chat/side-chat", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/agent-chat/side-chat")>(),
  startSideChat: sideChatMocks.start,
}));
vi.mock("@/components/workflows/launch-chat-workflow", () => ({ launchChatWorkflow: workflowMocks.launch }));
vi.mock("@/components/workflows/use-workflows-available", () => ({ useWorkflowsAvailable: () => workflowMocks.available }));

vi.mock("@/lib/delegation", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/delegation")>(),
  delegationList: vi.fn().mockResolvedValue([]),
  onDelegationChanged: vi.fn().mockResolvedValue(() => {}),
}));

let currentMessages: unknown[] = [];
let useRealTranscript = false;
let useRealComposer = false;
let composerRenders = 0;
let currentThreadsMap: Record<string, unknown[]> = {};
type SliceOverrides = {
  mode?: "default" | "plan" | "ask" | "debug";
  modePriorPermissionMode?: string | null;
  permissionMode?: string;
  sessionLaunchMode?: string;
  model?: string | null;
  effort?: string | null;
  contextWindow?: string | null;
  serviceTier?: string;
  resumeCursor?: Record<string, string> | null;
  hasDebugActivity?: boolean;
  debugActivityResolved?: boolean;
  inputDraft?: string;
  streaming?: boolean;
  lastPersistedEventId?: number | null;
  interrupted?: boolean;
  usageLimit?: import("@/lib/agent-chat/types").UsageLimitState | null;
  stagedAttachments?: unknown[];
};
let currentSliceOverrides: Record<string, SliceOverrides> = {};
let currentDraftsById: Record<
  string,
  {
    draftId: string;
    threadId: string;
    promotedTo: { workspaceId: string; paneId: string } | null;
    materializedTo?: { workspaceId: string; paneId: string; threadId: string } | null;
  }
> = {};
let workspaceIdForPaneOverride: string | null = "ws-home";
const setShowNewWorkspaceDialogMock = vi.fn();
const setActiveDraftMock = vi.fn();
const markDraftPromotedMock = vi.fn();
const clearDraftMock = vi.fn();
const setModelMock = vi.fn();
const setModeMock = vi.fn();
const setModePriorMock = vi.fn();
const setPermissionModeMock = vi.fn();
const setInputDraftMock = vi.fn();
const addStagedAttachmentMock = vi.fn();
const markRequestResolvedMock = vi.fn();
const setHasDebugActivityMock = vi.fn();
const setDebugActivityResolvedMock = vi.fn();
const setEffortMock = vi.fn();
const setContextWindowMock = vi.fn();
const setServiceTierMock = vi.fn();
const setResumeCursorMock = vi.fn();
const hydrateThreadMock = vi.fn();
const applyPayloadsTailMock = vi.fn();
const invalidateThreadCursorMock = vi.fn();
const unregisterMountedThreadMock = vi.fn();
const registerMountedThreadMock = vi.fn(() => unregisterMountedThreadMock);
const appendUserMessageMock = vi.fn();
const applyEventMock = vi.fn();

vi.mock("@legendapp/list/react", async () => {
  const React = await import("react");
  return { LegendList: React.forwardRef(function List(props: Record<string, any>, ref) {
    const node = React.useRef<HTMLDivElement>(null);
    React.useImperativeHandle(ref, () => ({
      getScrollableNode: () => node.current,
      getState: () => ({ scroll: 0, scrollLength: 500, isAtEnd: true, listen: () => () => {} }),
      scrollToEnd: () => Promise.resolve(), scrollToIndex: () => Promise.resolve(), scrollToOffset: () => Promise.resolve(),
    }));
    return <div ref={node}>{props.ListHeaderComponent}{props.data.map((item: unknown, index: number) =>
      <React.Fragment key={props.keyExtractor(item, index)}>{props.renderItem({ item, index })}</React.Fragment>
    )}{props.ListFooterComponent}</div>;
  }) };
});

vi.mock("./ChatHomeLanding", () => ({
  ChatHomeLanding: ({ composer }: { composer: React.ReactNode }) => (
    <div data-testid="home-landing">{composer}</div>
  ),
}));

vi.mock("./ChatTranscript", async (importOriginal) => {
  const { ChatTranscript: RealTranscript } = await importOriginal<typeof import("./ChatTranscript")>();
  const StubTranscript = ({
    messages,
    streaming,
    sessionStartedAt,
    sendAnchor,
    threadKey,
    onAcceptPlan,
    onRejectPlan,
    onEnterSubagent,
    subagentJumpRequest,
    onCancelQueued,
    onSendQueuedNow,
    onRevertTurn,
    onReadingBackChange,
  }: {
    messages: unknown[];
    streaming?: boolean;
    sessionStartedAt?: number;
    sendAnchor?: { clientNonce: string; nonce: number } | null;
    threadKey?: string | null;
    onAcceptPlan: (requestId: string) => void;
    onRejectPlan: (requestId: string) => void;
    onEnterSubagent?: (subagentId: string, inMain?: boolean) => void;
    subagentJumpRequest?: { cardId: string; subagentId?: string } | null;
    onCancelQueued?: (queuedId: string, text: string) => void;
    onSendQueuedNow?: (queuedId: string) => void;
    onRevertTurn?: (turnIndex: number) => void;
    onReadingBackChange?: (readingBack: boolean) => void;
  }) => (
    <div
      data-testid="transcript"
      data-streaming={String(streaming ?? false)}
      data-message-count={messages.length}
      data-send-anchor-nonce={sendAnchor ? String(sendAnchor.nonce) : ""}
      data-send-anchor-client-nonce={sendAnchor?.clientNonce ?? ""}
      data-thread-key={threadKey ?? ""}
      data-jump-card={subagentJumpRequest?.cardId}
      data-jump-child={subagentJumpRequest?.subagentId}
      data-session-started-at={
        sessionStartedAt == null ? "" : String(sessionStartedAt)
      }
    >
      <button
        data-testid="accept-plan"
        onClick={() => onAcceptPlan("req-1")}
      />
      <button
        data-testid="reject-plan"
        onClick={() => onRejectPlan("req-1")}
      />
      <button
        data-testid="enter-subagent"
        onClick={(event) => onEnterSubagent?.("sub-1", event.ctrlKey || event.metaKey)}
      />
      <button
        data-testid="cancel-queued"
        onClick={() => onCancelQueued?.("q-1", "queued follow-up")}
      />
      <button
        data-testid="send-queued-now"
        onClick={() => onSendQueuedNow?.("q-1")}
      />
      <button
        data-testid="revert-turn"
        onClick={() => onRevertTurn?.(1)}
      />
      <button data-testid="read-history" onClick={() => onReadingBackChange?.(true)} />
      <button data-testid="follow-tail" onClick={() => onReadingBackChange?.(false)} />
    </div>
  );
  return { ChatTranscript: (props: React.ComponentProps<typeof RealTranscript>) => useRealTranscript ? <RealTranscript {...props} /> : <StubTranscript {...props} /> };
});

vi.mock("./DebugCleanupBanner", () => ({
  DebugCleanupBanner: ({
    onCleanup,
    busy,
  }: {
    onCleanup: () => void;
    busy?: boolean;
  }) => (
    <button
      data-testid="debug-cleanup-banner"
      data-busy={busy ? "true" : "false"}
      onClick={onCleanup}
    />
  ),
}));

let lastDebugExitOpen = false;
let lastDebugExitOnChoose:
  | ((choice: "cleanup" | "leave" | "cancel") => void)
  | null = null;
vi.mock("./DebugExitDialog", () => ({
  DebugExitDialog: ({
    open,
    onChoose,
  }: {
    open: boolean;
    onChoose: (choice: "cleanup" | "leave" | "cancel") => void;
  }) => {
    lastDebugExitOpen = open;
    lastDebugExitOnChoose = onChoose;
    return open ? (
      <div data-testid="debug-exit-dialog">
        <button
          data-testid="debug-exit-cleanup"
          onClick={() => onChoose("cleanup")}
        />
        <button
          data-testid="debug-exit-leave"
          onClick={() => onChoose("leave")}
        />
        <button
          data-testid="debug-exit-cancel"
          onClick={() => onChoose("cancel")}
        />
      </div>
    ) : null;
  },
}));

vi.mock("./Composer", async (importOriginal) => {
  const { Composer: RealComposer } = await importOriginal<typeof import("./Composer")>();
  const { useRef } = await import("react");
  const StubComposer = ({
    zone1Override,
    belowComposerSlot,
    stripSlot,
    onSubmit,
    onStop,
    onContinueRun,
    interrupted,
    onModeRemove,
    onModeActivate,
    onModelChange,
    onProviderModelChange,
    onContextWindowChange,
    onServiceTierChange,
    onPermissionModeChange,
    provider,
    threadId,
    providerCliInstalled,
    providerAuthenticated,
    focusOnMount,
    configurationReady,
    sessionReady,
    sessionAwaitingIntent,
    draft,
    onDraftChange,
  }: {
    zone1Override?: React.ReactNode;
    belowComposerSlot?: React.ReactNode;
    stripSlot?: React.ReactNode;
    onSubmit: () => void;
    onStop: () => void;
    onContinueRun?: () => void;
    interrupted?: boolean;
    onModeRemove: () => void;
    onModeActivate: (mode: "plan" | "ask" | "debug") => void;
    onModelChange: (model: string) => void;
    onProviderModelChange: (
      provider: "claude" | "codex" | "cursor" | "grok" | "antigravity" | "opencode" | "hermes",
      model: string,
    ) => void;
    onContextWindowChange: (contextWindow: string) => void;
    onServiceTierChange?: (serviceTier: string) => void;
    onPermissionModeChange: (mode: string) => void;
    provider: "claude" | "codex" | "cursor" | "grok" | "antigravity" | "opencode" | "hermes" | "acp";
    threadId?: string | null;
    providerCliInstalled?: boolean | null;
    providerAuthenticated?: boolean | null;
    focusOnMount?: boolean;
    configurationReady?: boolean;
    sessionReady?: boolean;
    sessionAwaitingIntent?: boolean;
    draft: string;
    onDraftChange: (draft: string) => void;
  }) => {
    composerRenders++;
    const focusRequested = useRef(false);
    if (focusOnMount) focusRequested.current = true;
    return (
    <div
      data-testid="composer"
      data-provider={provider}
      data-thread-id={threadId}
      data-provider-cli-installed={String(providerCliInstalled)}
      data-provider-authenticated={String(providerAuthenticated)}
      data-focus-on-mount={focusRequested.current ? "true" : "false"}
      data-configuration-ready={configurationReady ? "true" : "false"}
      data-session-ready={sessionReady ? "true" : "false"}
      data-session-awaiting-intent={sessionAwaitingIntent ? "true" : "false"}
      data-interrupted={interrupted ? "true" : "false"}
    >
      <input
        data-testid="composer-draft"
        value={draft}
        onChange={(event) => onDraftChange(event.currentTarget.value)}
      />
      <div data-testid="composer-top-strip">{stripSlot}</div>
      <div data-testid="zone1">{zone1Override}</div>
      <div data-testid="below-composer">{belowComposerSlot}</div>
      <button data-testid="composer-submit" onClick={() => onSubmit()} />
      <button data-testid="composer-stop" onClick={() => onStop()} />
      <button
        data-testid="composer-continue"
        onClick={() => onContinueRun?.()}
      />
      <button data-testid="mode-remove" onClick={() => onModeRemove()} />
      <button
        data-testid="mode-activate-plan"
        onClick={() => onModeActivate("plan")}
      />
      <button
        data-testid="mode-activate-ask"
        onClick={() => onModeActivate("ask")}
      />
      <button
        data-testid="mode-activate-debug"
        onClick={() => onModeActivate("debug")}
      />
      <button
        data-testid="model-change"
        onClick={() => onModelChange("claude-sonnet-4-6")}
      />
      <button
        data-testid="grok-model-change"
        onClick={() => onModelChange("grok-future")}
      />
      <button
        data-testid="grok-model-change-a"
        onClick={() => onModelChange("grok-a")}
      />
      <button
        data-testid="grok-model-change-b"
        onClick={() => onModelChange("grok-b")}
      />
      <button
        data-testid="provider-model-change"
        onClick={() => onProviderModelChange("codex", "gpt-5.4")}
      />
      <button
        data-testid="context-window-change"
        onClick={() => onContextWindowChange("1m")}
      />
      <button
        data-testid="fast-mode-change"
        onClick={() => onServiceTierChange?.("fast")}
      />
      <button
        data-testid="standard-mode-change"
        onClick={() => onServiceTierChange?.("default")}
      />
      <button
        data-testid="permission-mode-change"
        onClick={() => onPermissionModeChange("ask")}
      />
    </div>
    );
  };
  return { Composer: (props: React.ComponentProps<typeof RealComposer>) => useRealComposer ? <RealComposer {...props} /> : <StubComposer {...props} /> };
});

vi.mock("./pickers/ThreadScopeRow", () => ({
  ThreadScopeRow: () => <button data-testid="thread-scope-row-stub" />,
}));

vi.mock("@/stores/ui-store", () => ({
  useUIStore: Object.assign(
    vi.fn((selector: (s: unknown) => unknown) =>
      selector({ rightPanelTabs: {}, setShowNewWorkspaceDialog: setShowNewWorkspaceDialogMock }),
    ),
    {
      getState: () => ({
        rightPanelTabs: {},
        setShowNewWorkspaceDialog: setShowNewWorkspaceDialogMock,
        setRightPanelTab: sideChatMocks.setRightPanelTab,
      }),
    },
  ),
}));

vi.mock("@/hooks/use-chat-code-plugin", () => ({ useChatCodePlugin: () => undefined }));

vi.mock("@/hooks/use-mcp-runtime", () => ({ useMcpRuntime: () => ({ runtimes: {} }) }));

vi.mock("@/hooks/use-agent-chat-events", () => ({
  useAgentChatEvents: vi.fn(),
}));

vi.mock("@/tauri/events", async (importOriginal) => ({
  withRetainedImages: (await importOriginal<typeof import("@/tauri/events")>())
    .withRetainedImages,
  onAgentChatDeliveryChanged: vi.fn().mockResolvedValue(() => {}),
  onAgentChatSessionsMerged: vi.fn().mockResolvedValue(() => {}),
  onAgentChatTurnCheckpoint: vi.fn().mockResolvedValue(() => {}),
  onAgentChatTurnCheckpointReverted: vi.fn().mockResolvedValue(() => {}),
  onAgentChatTurnCheckpointsInvalidated: vi.fn().mockResolvedValue(() => {}),
  onAgentChatQueuedTurnsChanged: vi.fn().mockResolvedValue(() => {}),
  onSecretRequestsChanged: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("@/tauri/commands", () => ({
  agentSecretRequests: vi.fn().mockResolvedValue([]),
  agentChatDeliveryAttention: vi.fn().mockResolvedValue([]),
  agentChatAcknowledgeDelivery: vi.fn().mockResolvedValue(undefined),
  agentChatRetryDelivery: vi.fn().mockResolvedValue(undefined),
  activateWorkspace: vi.fn().mockResolvedValue(undefined),
  agentChatCreatePane: vi.fn().mockResolvedValue("pane-new"),
  agentChatProviderHealth: vi.fn(() => new Promise(() => {})),
  listChatProviderCapabilities: vi.fn(() => new Promise(() => {})),
  agentChatGetSession: vi.fn().mockResolvedValue(null),
  agentChatInterruptTurn: vi.fn().mockResolvedValue(undefined),
  agentChatListMessages: vi.fn().mockResolvedValue([]),
  agentChatListMessagesAfter: vi.fn().mockResolvedValue([]),
  agentChatListMessagesTail: vi.fn(async (threadId: string) => {
    const { agentChatListMessagesAfter } = await import("@/tauri/commands");
    const rows = await agentChatListMessagesAfter(threadId, null);
    return { rows, total_rows: rows.length, complete: true };
  }),
  agentChatListMessagesBefore: vi.fn().mockResolvedValue([]),
  agentChatThreadHeadId: vi.fn().mockResolvedValue(null),
  agentChatTurnActive: vi.fn().mockResolvedValue(false),
  agentChatListQueuedTurns: vi.fn().mockResolvedValue([]),
  agentChatCancelSavedQueuedTurn: vi.fn().mockResolvedValue(true),
  agentChatEditQueuedTurn: vi.fn().mockResolvedValue(true),
  agentChatMoveQueuedTurn: vi.fn().mockResolvedValue(true),
  agentChatSendSavedQueuedTurn: vi.fn().mockResolvedValue({ turn_id: "", queued_id: null }),
  agentChatListSessions: vi.fn().mockResolvedValue([]),
  agentChatListTurnCheckpoints: vi.fn().mockResolvedValue([]),
  agentChatForkOrigin: vi.fn().mockResolvedValue(null),
  agentChatRevertTurnCheckpoint: vi.fn().mockResolvedValue([]),
  agentChatUndoTurnRevert: vi.fn().mockResolvedValue(undefined),
  agentChatRespondToRequest: vi.fn().mockResolvedValue(undefined),
  agentChatCancelQueuedTurn: vi.fn().mockResolvedValue(true),
  agentChatResumeAfterUsageLimit: vi.fn().mockResolvedValue(undefined),
  agentChatCancelUsageResume: vi.fn().mockResolvedValue(undefined),
  agentChatSendTurn: vi.fn().mockResolvedValue(undefined),
  agentChatSendQueuedTurnNow: vi.fn().mockResolvedValue(undefined),
  agentChatSetModel: vi.fn().mockResolvedValue(undefined),
  agentChatSetServiceTier: vi.fn().mockResolvedValue(undefined),
  agentChatSetPermissionMode: vi.fn().mockResolvedValue(undefined),
  agentChatStartSession: vi.fn().mockResolvedValue("thread-new"),
  agentChatStopSession: vi.fn().mockResolvedValue(undefined),
  agentChatSwitchProvider: vi.fn().mockResolvedValue("thread-x"),
  agentChatUpdateSessionConfig: vi.fn().mockResolvedValue(undefined),
  grepCountPattern: vi.fn().mockResolvedValue(0),
  applyPreset: vi.fn().mockResolvedValue(undefined),
  createEmptyWorkspace: vi.fn().mockResolvedValue("ws-empty"),
  createWorktreeWorkspaceResult: vi
    .fn()
    .mockResolvedValue({ workspaceId: "ws-new", cwd: null, adopted: false }),
  generateBranchName: vi.fn().mockResolvedValue("ai-named-branch"),
  generateRandomBranchName: vi.fn().mockResolvedValue("random-branch"),
  generateWorkspaceTitle: vi.fn().mockResolvedValue("AI Workspace Title"),
  getHomeDir: vi.fn().mockResolvedValue("/home/user"),
  renameWorkspace: vi.fn().mockResolvedValue(undefined),
  primeChatMcp: vi.fn().mockResolvedValue(undefined),
  hostsList: vi.fn().mockResolvedValue([]),
  listMcpServers: vi.fn().mockResolvedValue([]),
  startSkillsWatcher: vi.fn().mockResolvedValue(undefined),
  listChatSlashCommands: vi.fn().mockResolvedValue([]),
  checkProviderAuth: vi.fn().mockResolvedValue({
    kind: "github",
    supported: true,
    installed: true,
    authenticated: true,
    username: "test",
  }),
  stageChatImage: vi
    .fn()
    .mockResolvedValue({ path: "/staging/x.png", media_type: "image/png" }),
  discardStagedChatImage: vi.fn().mockResolvedValue(undefined),
  readChatImage: vi
    .fn()
    .mockResolvedValue({ bytes: new Uint8Array(), media_type: "image/png" }),
}));

const HOME_APP_STATE = {
  appState: {
    active_workspace_id: "ws-home",
    workspaces: [
      {
        workspace_id: "ws-home",
        workspace_type: "standard",
        project_root: "/home/user",
        cwd: "/home/user",
      },
    ],
  },
  homeDir: "/home/user",
};
const mockAppState: { appState: unknown; homeDir: string | null } =
  { ...HOME_APP_STATE };

vi.mock("@/stores/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/stores/app-store")>(),
  useAppStore: Object.assign(
    vi.fn((selector) => selector(mockAppState)),
    { getState: () => mockAppState },
  ),
  useHomeDir: () => "/home/user",
  findWorkspaceIdForPane: () => workspaceIdForPaneOverride,
  groupWorkspacesByProject: (
    workspaces: Array<{ project_root: string; workspace_id: string }>,
  ) =>
    Array.from(
      workspaces
        .reduce(
          (acc, ws) => {
            const path = ws.project_root;
            if (!acc.has(path)) {
              acc.set(path, { projectPath: path, workspaces: [] });
            }
            acc.get(path)!.workspaces.push(ws);
            return acc;
          },
          new Map<
            string,
            {
              projectPath: string;
              workspaces: Array<{ workspace_id: string }>;
            }
          >(),
        )
        .values(),
    ),
}));

const openImportedHistoryDraftMock = vi.fn();

vi.mock("@/stores/chat-draft-store", () => ({
  useChatDraftStore: Object.assign(
    vi.fn((selector) =>
      selector({
        draftsById: currentDraftsById,
        setActiveDraft: setActiveDraftMock,
        markPromoted: markDraftPromotedMock,
        clearDraft: clearDraftMock,
      }),
    ),
    {
      getState: () => ({
        draftsById: currentDraftsById,
        setActiveDraft: setActiveDraftMock,
        markPromoted: markDraftPromotedMock,
        clearDraft: clearDraftMock,
        openImportedHistoryDraft: openImportedHistoryDraftMock,
      }),
    },
  ),
}));

vi.mock("@/stores/agent-chat-store", () => {
  function makeSlice(messages: unknown[], overrides: SliceOverrides = {}) {
    return {
      messages,
      inputDraft: overrides.inputDraft ?? "",
      streaming: overrides.streaming ?? false,
      activeTurnId: null,
      model: overrides.model ?? null,
      permissionMode: overrides.permissionMode ?? "bypassPermissions",
      sessionLaunchMode:
        overrides.sessionLaunchMode ?? "bypassPermissions",
      resumeCursor: overrides.resumeCursor ?? null,
      mode: overrides.mode ?? "default",
      modePriorPermissionMode: overrides.modePriorPermissionMode ?? null,
      effort: overrides.effort ?? null,
      contextWindow: overrides.contextWindow ?? null,
      serviceTier: overrides.serviceTier ?? "default",
      hasDebugActivity: overrides.hasDebugActivity ?? false,
      debugActivityResolved: overrides.debugActivityResolved ?? false,
      pendingRequestIds: [],
      lastPersistedEventId: overrides.lastPersistedEventId ?? null,
      interrupted: overrides.interrupted ?? false,
      usageLimit: overrides.usageLimit ?? null,
      stagedAttachments: overrides.stagedAttachments ?? [],
    };
  }
  function buildThreads() {
    const threads: Record<string, unknown> = {
      "thread-x": makeSlice(
        currentMessages,
        currentSliceOverrides["thread-x"],
      ),
    };
    for (const [tid, msgs] of Object.entries(currentThreadsMap)) {
      threads[tid] = makeSlice(msgs, currentSliceOverrides[tid]);
    }
    return threads;
  }
  const noop = () => {};
  const mockStore = Object.assign(
    vi.fn((selector: (state: unknown) => unknown) => {
      const state = {
        threads: buildThreads(),
        ensureThread: noop,
        setInputDraft: setInputDraftMock,
        setModel: setModelMock,
        setPermissionMode: setPermissionModeMock,
        setSessionLaunchMode: noop,
        setEffort: setEffortMock,
        setContextWindow: setContextWindowMock,
        setServiceTier: setServiceTierMock,
        setResumeCursor: setResumeCursorMock,
        setMode: setModeMock,
        setModePriorPermissionMode: setModePriorMock,
        setHasDebugActivity: setHasDebugActivityMock,
        setDebugActivityResolved: setDebugActivityResolvedMock,
        migrateThreadId: noop,
        appendUserMessage: noop,
        removeUserMessageByNonce: noop,
        addStagedAttachment: addStagedAttachmentMock,
        updateStagedAttachment: noop,
        removeStagedAttachment: noop,
        clearStagedAttachments: noop,
        markRequestResponding: noop,
        markRequestResolved: markRequestResolvedMock,
        applyEvent: noop,
      };
      return selector(state);
    }),
    {
      getState: () => ({
        threads: buildThreads(),
        applyEvent: applyEventMock,
        applyLiveEvents: vi.fn(),
        ensureThread: vi.fn(),
        setPermissionMode: vi.fn(),
        setSessionLaunchMode: vi.fn(),
        setModel: setModelMock,
        setEffort: setEffortMock,
        setContextWindow: setContextWindowMock,
        setServiceTier: setServiceTierMock,
        setMode: setModeMock,
        appendUserMessage: appendUserMessageMock,
        hydrateThread: hydrateThreadMock,
        applyPayloadsTail: applyPayloadsTailMock,
        invalidateThreadCursor: invalidateThreadCursorMock,
        evictColdThreads: vi.fn(),
      }),
    },
  );
  return {
    useAgentChatStore: mockStore,
    DEFAULT_THREAD_PERMISSION_MODE: "bypassPermissions",
    registerMountedThread: () => registerMountedThreadMock(),
  };
});

import { AgentChatPane } from "./AgentChatPane";
import { useAgentChatEvents } from "@/hooks/use-agent-chat-events";
import { useRemoteConnectionStore } from "@/remote/remote-connection-store";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TranscriptCacheProvider } from "./transcript-cache";
import { TranscriptBindingContext } from "./transcript-cache-binding";
import { onDelegationChanged } from "@/lib/delegation";
import {
  agentChatGetSession,
  agentChatInterruptTurn,
  agentChatListMessages,
  agentChatListMessagesAfter,
  agentChatThreadHeadId,
  agentChatTurnActive,
  agentChatListSessions,
  agentChatRespondToRequest,
  agentChatSendTurn,
  agentChatSetServiceTier,
  agentChatSetModel,
  agentChatSetPermissionMode,
  agentChatStartSession,
  agentChatStopSession,
  agentChatSwitchProvider,
  agentChatUpdateSessionConfig,
  grepCountPattern,
  checkProviderAuth,
  type AgentChatSessionRecord,
} from "@/tauri/commands";
import { _resetProviderAuthCache, NO_OPERATIONS } from "@/lib/provider-auth";
import { useProviderCapabilities } from "@/stores/provider-capabilities-store";
import { useCustomAcp } from "@/stores/custom-acp-store";
import { useProviderRuntimeIntent } from "@/stores/provider-runtime-intent-store";
import { useSettingsStore } from "@/stores/settings-store";
import { toast } from "sonner";
import type { ChatModelInfo } from "@/tauri/types";

describe("AgentChatPane question selection replies", () => {
  beforeEach(() => {
    currentThreadsMap = {};
    currentSliceOverrides = {};
    currentMessages = [{
      kind: "permission_request", id: "form-question", request_id: "form-question",
      seq: 1, turn_id: "turn-question", request_kind: "user-input",
      resolution: { state: "pending" },
      payload: { questions: [{ question: "Features?", multiSelect: true,
        options: [{ label: "with, comma", description: "" }, { label: "B", description: "" }],
      }] },
    }];
    vi.mocked(agentChatRespondToRequest).mockClear();
  });

  it.each(["opencode", "claude", "cursor"] as const)(
    "preserves the %s provider's answer contract at IPC",
    async (provider) => {
      const view = render(<TooltipProvider><AgentChatPane pane={{ ...pane, provider }} /></TooltipProvider>);
      fireEvent.click(await view.findByText("with, comma"));
      fireEvent.click(view.getByText("B"));
      fireEvent.click(view.getByText("Send"));
      await waitFor(() => expect(agentChatRespondToRequest).toHaveBeenCalledWith(
        provider, "thread-x", "form-question", expect.objectContaining({
          decision: "allow",
          updated_input: expect.objectContaining({ answers: {
            "Features?": provider === "opencode" ? ["with, comma", "B"] : "with, comma, B",
          } }),
        }),
      ));
    },
  );
});

const pane = {
  kind: "agent_chat" as const,
  pane_id: "pane-1",
  title: "Chat",
  thread_id: "thread-x",
  provider: "claude" as const,
  cwd: "/home/user",
};

beforeEach(() => {
  vi.mocked(agentChatGetSession).mockReset().mockResolvedValue(null);
  useProviderRuntimeIntent.getState().reset();
  useProviderRuntimeIntent.getState().observe("claude");
});

afterEach(cleanup);
afterEach(() => {
  cleanup();
  useRealTranscript = false;
  useRealComposer = false;
  useProviderRuntimeIntent.getState().reset();
});

function cachedPane(threadId = "thread-x", includeFresh = false) {
  const binding = { key: threadId, workspaceId: "ws-home", threadKey: threadId, provider: "claude" as const, cwd: "/home/user" };
  return <TooltipProvider><TranscriptCacheProvider activeKey={threadId} validKeys={[threadId]}>
    <TranscriptBindingContext.Provider value={binding}>
      <AgentChatPane pane={{ ...pane, thread_id: threadId }} />
    </TranscriptBindingContext.Provider>
    {includeFresh && <AgentChatPane pane={{ ...pane, pane_id: "fresh-pane", thread_id: null }} />}
  </TranscriptCacheProvider></TooltipProvider>;
}

async function interactWithCachedTranscript(container: HTMLElement) {
  const target = await waitFor(() => {
    const node = container.querySelector("[data-transcript-cache-host] > div");
    if (!node) throw new Error("Cached transcript has not mounted");
    return node;
  }, { timeout: 4000 });
  fireEvent.pointerDown(target);
  fireEvent.keyDown(target, { key: "ArrowDown" });
  fireEvent.focus(target);
}

describe("AgentChatPane remote task launcher", () => {
  it("keeps failed native task updates visible after successful list readback and offers recovery", async () => {
    vi.mocked(onDelegationChanged).mockRejectedValueOnce(new Error("Task listener offline"));
    currentMessages = [{ kind: "assistant_message", id: "parent-answer", seq: 1, text: "Ready", streaming: false, turn_id: "t" }];
    currentThreadsMap = {};
    currentSliceOverrides = { "thread-x": { model: "already-seeded" } };
    const view = render(<AgentChatPane pane={pane} />);
    expect(await view.findByText("Remote task updates paused")).toBeInTheDocument();
    expect(view.getByText("Task listener offline")).toBeInTheDocument();
    const row = view.getByText("Remote task updates paused").closest('[data-testid="composer-strip-row"]');
    expect(row).toHaveAttribute("data-kind", "error");
    expect(within(row as HTMLElement).getByRole("status")).toHaveTextContent("Task listener offline");
    fireEvent.click(view.getByRole("button", { name: "Retry remote task updates" }));
    await waitFor(() => expect(view.queryByText("Remote task updates paused")).not.toBeInTheDocument());
  });

  it("skips remote tasks in the web remote, which refuses delegation", async () => {
    const { delegationList } = await import("@/lib/delegation");
    vi.mocked(delegationList).mockClear();
    vi.mocked(delegationList).mockRejectedValue(new Error("REMOTE_UNSUPPORTED: delegation requires the desktop app"));
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ = true;
    try {
      currentMessages = [{ kind: "assistant_message", id: "parent-answer", seq: 1, text: "Ready", streaming: false, turn_id: "t" }];
      currentThreadsMap = {};
      currentSliceOverrides = { "thread-x": { model: "already-seeded" } };
      const view = render(<AgentChatPane pane={pane} />);
      await waitFor(() => expect(view.getByRole("textbox")).not.toHaveAttribute("readonly"));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      expect(delegationList).not.toHaveBeenCalled();
      expect(view.queryByText("Remote tasks unavailable")).toBeNull();
    } finally {
      delete (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__;
      vi.mocked(delegationList).mockResolvedValue([]);
    }
  });

  it("opens host consent without sending, rebinding or discarding the parent composer", async () => {
    useRealComposer = true;
    currentMessages = [{ kind: "assistant_message", id: "parent-answer", seq: 1, text: "Ready", streaming: false, turn_id: "t" }];
    currentThreadsMap = {};
    currentSliceOverrides = { "thread-x": { model: "already-seeded", inputDraft: "Keep this unsent draft" } };
    const view = render(<TooltipProvider><AgentChatPane pane={pane} /></TooltipProvider>);
    await waitFor(() => expect(view.container.querySelector("textarea")).toHaveValue("Keep this unsent draft"));
    const textarea = view.container.querySelector("textarea")!;
    textarea.setSelectionRange(2, 10);
    vi.mocked(agentChatSendTurn).mockClear();
    setInputDraftMock.mockClear();
    fireEvent.click(view.getByRole("button", { name: "Add context or change mode" }));
    fireEvent.click(await view.findByText("Run on host…"));
    expect(await view.findByRole("dialog", { name: "Run on host" })).toBeInTheDocument();
    expect(view.container.querySelector("textarea")).toBe(textarea);
    expect(textarea).toHaveValue("Keep this unsent draft");
    expect(agentChatSendTurn).not.toHaveBeenCalled();
    expect(setInputDraftMock).not.toHaveBeenCalled();
  });
});

describe("AgentChatPane real cached provenance", () => {
  beforeEach(() => {
    useRealTranscript = true;
    currentMessages = [{ kind: "assistant_message", id: "copy", seq: 1, text: "Imported answer", streaming: false, turn_id: "t" }];
    currentThreadsMap = { "other-thread": currentMessages };
    currentSliceOverrides = { "thread-x": { model: "already-seeded" }, "other-thread": { model: "already-seeded" } };
    currentDraftsById = {};
    useProviderRuntimeIntent.getState().reset();
    vi.mocked(agentChatStartSession).mockClear();
    vi.mocked(agentChatSendTurn).mockClear();
  });
  it("keeps imported and metadata-pending assistant prose passive even when provider intent was already observed", async () => {
    const prose = "[External](https://private.example.test/page)\n\n![Remote](https://private.example.test/secret.png)\n\n![Local](/project/private.png)\n\n[Local reference](/project/private.png)";
    currentMessages = [
      { kind: "user_message", id: "user", seq: 1, text: prose, turn_id: "t" },
      { kind: "assistant_message", id: "assistant", seq: 2, text: prose, streaming: false, turn_id: "t" },
    ];
    useProviderRuntimeIntent.getState().observe("claude");
    const observeIntent = vi.spyOn(useProviderRuntimeIntent.getState(), "observe");
    let metadata!: (record: AgentChatSessionRecord | null) => void;
    vi.mocked(agentChatGetSession).mockImplementationOnce(() => new Promise((r) => { metadata = r; }));
    const view = render(cachedPane());
    const assertPassive = () => {
      expect(view.container.querySelector('[data-message-id="user"]')?.textContent).toContain("![Remote]");
      const markdown = view.container.querySelector(".chat-markdown")!;
      expect(markdown).not.toBeNull();
      expect(markdown.querySelectorAll("img")).toHaveLength(0);
      expect(markdown.textContent).toContain("Remote");
      expect(markdown.textContent).toContain("Local");
    };
    await waitFor(() => {
      expect(view.container.querySelector('[data-message-id="user"]')).not.toBeNull();
    }, { timeout: 4000 });
    assertPassive();
    expect(view.queryByTestId("composer")).toBeNull();
    await interactWithCachedTranscript(view.container);
    expect(observeIntent).not.toHaveBeenCalled();
    await act(async () => metadata({ imported_from: "claude:fixture" } as AgentChatSessionRecord));
    assertPassive();
    await interactWithCachedTranscript(view.container);
    expect(observeIntent).not.toHaveBeenCalled();
    observeIntent.mockRestore();
    expect(agentChatStartSession).not.toHaveBeenCalled();
    expect(agentChatSendTurn).not.toHaveBeenCalled();
  });
  it("keeps the normal live cached transcript intent capture", async () => {
    const view = render(cachedPane());
    await waitFor(() => expect(view.getByTestId("composer")).toBeInTheDocument());
    await interactWithCachedTranscript(view.container);
    expect(useProviderRuntimeIntent.getState().providers.claude).toBe(true);
  });
  it("never launches an unbound pane from pending, failed or imported cache interactions", async () => {
    let reject!: (error: Error) => void;
    vi.mocked(agentChatGetSession).mockImplementationOnce(() => new Promise((_resolve, r) => { reject = r; }));
    const view = render(cachedPane("thread-x", true));
    await interactWithCachedTranscript(view.container);
    expect(useProviderRuntimeIntent.getState().providers.claude).not.toBe(true);
    await act(async () => reject(new Error("metadata offline")));
    await interactWithCachedTranscript(view.container);
    expect(useProviderRuntimeIntent.getState().providers.claude).not.toBe(true);
    vi.mocked(agentChatGetSession).mockResolvedValueOnce({ imported_from: "claude:fixture" } as AgentChatSessionRecord);
    fireEvent.click(view.getByRole("button", { name: "Retry conversation check" }));
    await waitFor(() => expect(view.getByTestId("composer")).toBeInTheDocument());
    await interactWithCachedTranscript(view.container);
    expect(useProviderRuntimeIntent.getState().providers.claude).not.toBe(true);
    expect(agentChatStartSession).not.toHaveBeenCalled();
    expect(agentChatSendTurn).not.toHaveBeenCalled();
  });
  it("keeps imported history passive when stale live metadata completes after a switch", async () => {
    let resolveOld!: (record: AgentChatSessionRecord | null) => void;
    let resolveCurrent!: (record: AgentChatSessionRecord | null) => void;
    useProviderRuntimeIntent.getState().observe("claude");
    vi.mocked(agentChatGetSession)
      .mockImplementationOnce(() => new Promise((r) => { resolveOld = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveCurrent = r; }));
    const view = render(cachedPane());
    view.rerender(cachedPane("other-thread"));
    await act(async () => resolveCurrent({ imported_from: "claude:fixture" } as AgentChatSessionRecord));
    await act(async () => resolveOld(null));
    await interactWithCachedTranscript(view.container);
    expect(view.getByTestId("composer")).toBeInTheDocument();
    expect(useProviderRuntimeIntent.getState().providers.claude).toBe(true);
    expect(agentChatStartSession).not.toHaveBeenCalled();
    expect(agentChatSendTurn).not.toHaveBeenCalled();
  });
});

describe("AgentChatPane real startup composer", () => {
  beforeEach(() => {
    useRealComposer = true;
    currentMessages = [];
    currentThreadsMap = {};
    currentSliceOverrides = {};
    currentDraftsById = {};
    useProviderRuntimeIntent.getState().reset();
    vi.mocked(agentChatStartSession).mockClear();
    vi.mocked(agentChatSendTurn).mockClear();
    setInputDraftMock.mockImplementation((id: string, inputDraft: string) => {
      currentThreadsMap[id] ??= [];
      currentSliceOverrides[id] = { ...currentSliceOverrides[id], inputDraft };
    });
  });
  afterEach(() => { setInputDraftMock.mockReset(); });

  it("puts the caret in the active empty pane without launching a restored provider", async () => {
    vi.mocked(agentChatStartSession).mockImplementationOnce(() => new Promise(() => {}));
    const empty = { ...pane, thread_id: null };
    const view = render(<TooltipProvider><AgentChatPane pane={empty} active={false} /></TooltipProvider>);
    const input = view.getByRole("textbox");
    expect(input).not.toHaveFocus();
    view.rerender(<TooltipProvider><AgentChatPane pane={empty} active /></TooltipProvider>);
    expect(input).toHaveFocus();
    expect(useProviderRuntimeIntent.getState().providers).toEqual({});
    expect(agentChatStartSession).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "a" });
    await waitFor(() => expect(agentChatStartSession).toHaveBeenCalledTimes(1));
  });

  it("leaves the keyboard closed when activating an empty chat on a wide touch screen", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(pointer: coarse)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    try {
      const empty = { ...pane, thread_id: null };
      const view = render(<TooltipProvider><AgentChatPane pane={empty} active={false} /></TooltipProvider>);
      view.rerender(<TooltipProvider><AgentChatPane pane={empty} active /></TooltipProvider>);
      expect(view.getByRole("textbox")).not.toHaveFocus();
      expect(useProviderRuntimeIntent.getState().providers).toEqual({});
      expect(agentChatStartSession).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("focuses a restored empty thread only after checking its history", async () => {
    const view = render(<TooltipProvider><AgentChatPane pane={pane} active /></TooltipProvider>);
    const input = await view.findByRole("textbox");
    await waitFor(() => expect(input).toHaveFocus());
    expect(useProviderRuntimeIntent.getState().providers).toEqual({});
    expect(agentChatStartSession).not.toHaveBeenCalled();
  });

  it("rejects unsupported files even when the image picker ignores the accept filter", async () => {
    const error = vi.spyOn(toast, "error").mockReturnValue("unsupported-image");
    addStagedAttachmentMock.mockClear();
    try {
      const view = render(<TooltipProvider><AgentChatPane pane={pane} /></TooltipProvider>);
      const input = await view.findByTestId("composer-image-file-input");
      const file = new File(["<svg/>"], "diagram.svg", { type: "image/svg+xml" });
      fireEvent.change(input, { target: { files: [file] } });
      await waitFor(() => expect(error).toHaveBeenCalledWith("Image type not supported", expect.anything()));
      expect(addStagedAttachmentMock).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("leaves focus with an existing input when a chat arrives late", async () => {
    const view = render(<input aria-label="Search" />);
    const search = view.getByLabelText("Search");
    search.focus();
    view.rerender(<><input aria-label="Search" /><TooltipProvider>
      <AgentChatPane pane={{ ...pane, thread_id: null }} active />
    </TooltipProvider></>);
    expect(search).toHaveFocus();
  });

  it("enables the real composer after identifying imported history", async () => {
    useProviderRuntimeIntent.getState().observe("claude");
    let metadata!: (record: AgentChatSessionRecord | null) => void;
    vi.mocked(agentChatGetSession).mockImplementationOnce(() => new Promise((r) => { metadata = r; }));
    const view = render(<TooltipProvider><AgentChatPane pane={pane} /></TooltipProvider>);
    expect(view.queryByRole("textbox")).toBeNull();
    await act(async () => metadata({ imported_from: "claude:fixture" } as AgentChatSessionRecord));
    expect(view.getByRole("textbox")).not.toHaveAttribute("readonly");
    expect(view.queryByText(/Read-only copy/)).toBeNull();
    expect(agentChatStartSession).not.toHaveBeenCalled();
  });
  it("keeps the focused startup composer readonly on metadata failure and re-enables it after retry", async () => {
    let reject!: (error: Error) => void;
    vi.mocked(agentChatStartSession).mockResolvedValueOnce("retry-thread");
    vi.mocked(agentChatGetSession).mockImplementationOnce(() => new Promise((_r, r) => { reject = r; }));
    const view = render(<TooltipProvider><AgentChatPane pane={{ ...pane, thread_id: null }} /></TooltipProvider>);
    const textarea = view.getByRole("textbox") as HTMLTextAreaElement;
    act(() => textarea.focus());
    fireEvent.change(textarea, { target: { value: "keep my draft" } });
    textarea.setSelectionRange(2, 5);
    await waitFor(() => expect(agentChatGetSession).toHaveBeenCalledWith("retry-thread"));
    await act(async () => reject(new Error("metadata offline")));
    expect(view.getByRole("textbox")).toBe(textarea);
    expect(document.activeElement).toBe(textarea);
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([2, 5]);
    expect(textarea).toHaveAttribute("readonly");
    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.keyDown(textarea, { key: "Tab", shiftKey: true });
    expect(agentChatSendTurn).not.toHaveBeenCalled();
    vi.mocked(agentChatGetSession).mockResolvedValueOnce(null);
    fireEvent.click(view.getByRole("button", { name: "Retry conversation check" }));
    await waitFor(() => expect(textarea).not.toHaveAttribute("readonly"));
    expect(view.getByRole("textbox")).toBe(textarea);
    expect(textarea.value).toBe("keep my draft");
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([2, 5]);
  });
  it("keeps remote task polling quiet until successful startup persists its parent", async () => {
    const { delegationList } = await import("@/lib/delegation");
    vi.mocked(delegationList).mockClear();
    let finish!: (id: string) => void;
    let persisted = false;
    vi.mocked(agentChatStartSession).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    vi.mocked(delegationList).mockImplementation(async () => {
      if (!persisted) throw new Error("Parent is missing from the canonical session database");
      return [];
    });
    const tree = (threadId: string | null) => <TooltipProvider><AgentChatPane pane={{ ...pane, thread_id: threadId }} /></TooltipProvider>;
    const view = render(tree(null));
    expect(view.queryByText("Remote tasks unavailable")).toBeNull();
    expect(delegationList).not.toHaveBeenCalled();
    act(() => view.getByRole("textbox").focus());
    await waitFor(() => expect(agentChatStartSession).toHaveBeenCalledOnce());
    const requested = vi.mocked(agentChatStartSession).mock.calls[0][2].thread_id;
    view.rerender(tree(requested));
    await waitFor(() => expect(agentChatGetSession).toHaveBeenCalledWith(requested));
    await act(async () => Promise.resolve());
    persisted = true;
    await act(async () => finish(requested));
    expect(view.queryByText("Remote tasks unavailable")).toBeNull();
    await waitFor(() => expect(delegationList).toHaveBeenCalled());
    vi.mocked(delegationList).mockResolvedValue([]);
  });
  it("preserves focus and draft when the backend publishes its binding before startup completes", async () => {
    let start!: (id: string) => void;
    let metadata!: (record: AgentChatSessionRecord | null) => void;
    vi.mocked(agentChatStartSession).mockImplementationOnce(() => new Promise((r) => { start = r; }));
    vi.mocked(agentChatGetSession).mockImplementationOnce(() => new Promise((r) => { metadata = r; }));
    const tree = (threadId: string | null) => <TooltipProvider><AgentChatPane pane={{ ...pane, thread_id: threadId }} /></TooltipProvider>;
    const view = render(tree(null));
    const textarea = view.getByRole("textbox") as HTMLTextAreaElement;
    act(() => textarea.focus());
    fireEvent.change(textarea, { target: { value: "unfinished draft" } });
    textarea.setSelectionRange(3, 7);
    await waitFor(() => expect(agentChatStartSession).toHaveBeenCalledOnce());
    const requestedId = vi.mocked(agentChatStartSession).mock.calls[0][2].thread_id;
    view.rerender(tree(requestedId));
    expect(view.getByRole("textbox")).toBe(textarea);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value).toBe("unfinished draft");
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([3, 7]);
    expect(textarea).toHaveAttribute("readonly");
    await act(async () => start(requestedId));
    await act(async () => metadata(null));
    expect(view.getByRole("textbox")).toBe(textarea);
    expect(document.activeElement).toBe(textarea);
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([3, 7]);
  });
  it("retains the real textarea, focused draft and caret across deferred startup and metadata", async () => {
    let start!: (id: string) => void;
    let metadata!: (record: AgentChatSessionRecord | null) => void;
    vi.mocked(agentChatStartSession).mockImplementationOnce(() => new Promise((r) => { start = r; }));
    vi.mocked(agentChatGetSession).mockImplementationOnce(() => new Promise((r) => { metadata = r; }));
    const view = render(<TooltipProvider><AgentChatPane pane={{ ...pane, thread_id: null }} /></TooltipProvider>);
    const textarea = view.getByRole("textbox") as HTMLTextAreaElement;
    act(() => textarea.focus());
    fireEvent.change(textarea, { target: { value: "draft in progress" } });
    textarea.setSelectionRange(6, 11);
    await waitFor(() => expect(agentChatStartSession).toHaveBeenCalledOnce());
    expect(document.activeElement).toBe(textarea);
    await act(async () => start("thread-started"));
    expect(view.getByRole("textbox")).toBe(textarea);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value).toBe("draft in progress");
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([6, 11]);
    expect(textarea).toHaveAttribute("readonly");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(agentChatSendTurn).not.toHaveBeenCalled();
    await act(async () => metadata(null));
    expect(view.getByRole("textbox")).toBe(textarea);
    expect(document.activeElement).toBe(textarea);
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([6, 11]);
    expect(textarea).not.toHaveAttribute("readonly");
  });
});

describe("AgentChatPane imported provenance", () => {
  beforeEach(() => {
    currentMessages = [{ kind: "assistant_text", id: "copy", text: "Imported answer" }];
    currentThreadsMap = {};
    currentSliceOverrides = { "thread-x": { model: "already-seeded" } };
    currentDraftsById = {};
    vi.mocked(agentChatGetSession).mockReset();
    vi.mocked(agentChatStartSession).mockClear();
    vi.mocked(agentChatSendTurn).mockClear();
    useProviderRuntimeIntent.getState().reset();
  });
  afterEach(() => { vi.mocked(agentChatGetSession).mockReset().mockResolvedValue(null); });
  it("blocks interaction until metadata loads, then enables the imported composer", async () => {
    let resolve!: (record: AgentChatSessionRecord) => void;
    vi.mocked(agentChatGetSession).mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
    const view = render(<AgentChatPane pane={pane} />);
    expect(view.queryByTestId("composer")).toBeNull();
    expect(view.getByText("Checking conversation…")).toBeInTheDocument();
    fireEvent.pointerDown(view.container.firstElementChild!);
    expect(useProviderRuntimeIntent.getState().providers.claude).not.toBe(true);
    await act(async () => resolve({ imported_from: "claude:fixture" } as AgentChatSessionRecord));
    expect(view.getByTestId("composer")).toHaveAttribute("data-session-ready", "true");
    expect(view.queryByText(/Read-only copy/)).toBeNull();
    fireEvent.pointerDown(view.container.firstElementChild!);
    expect(useProviderRuntimeIntent.getState().providers.claude).not.toBe(true);
    expect(agentChatStartSession).not.toHaveBeenCalled();
    expect(agentChatSendTurn).not.toHaveBeenCalled();
  });
  it("sends to the imported thread and offers a new draft with history on resume failure", async () => {
    vi.mocked(agentChatGetSession).mockResolvedValueOnce({ imported_from: "claude" } as AgentChatSessionRecord);
    vi.mocked(agentChatSendTurn).mockRejectedValueOnce(
      "local_import_resume_failed: The original working directory is unavailable.",
    );
    currentSliceOverrides["thread-x"].inputDraft = "Continue the parser change";
    const view = render(<AgentChatPane pane={pane} />);
    fireEvent.click(await view.findByTestId("composer-submit"));
    expect(agentChatSendTurn).toHaveBeenCalledWith("claude", expect.objectContaining({
      thread_id: "thread-x",
      display_text: "Continue the parser change",
    }));
    expect(await view.findByText(/The original working directory is unavailable/)).toBeInTheDocument();
    fireEvent.click(view.getByRole("button", { name: "Start new chat with this history as context" }));
    expect(openImportedHistoryDraftMock).toHaveBeenCalledWith(
      "thread-x",
      "Continue the parser change",
    );
    expect(agentChatStartSession).not.toHaveBeenCalled();
  });

  it("rechecks provenance when the thread changes, and fails closed with a retry", async () => {
    vi.mocked(agentChatGetSession).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("Metadata unavailable")).mockResolvedValueOnce({ imported_from: "codex:fixture" } as AgentChatSessionRecord);
    const view = render(<AgentChatPane pane={pane} />);
    await waitFor(() => expect(view.getByTestId("composer")).toBeInTheDocument());
    view.rerender(<AgentChatPane pane={{ ...pane, thread_id: "another-thread" }} />);
    expect(view.queryByTestId("composer")).toBeNull();
    await waitFor(() => expect(view.getByText(/Metadata unavailable/)).toBeInTheDocument());
    expect(view.queryByTestId("composer")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Retry conversation check" }));
    await waitFor(() => expect(view.getByTestId("composer")).toBeInTheDocument());
  });
});

describe("AgentChatPane provider runtime intent", () => {
  it("keeps a new custom-ACP pane idle until an instance is explicitly selected", async () => {
    useProviderRuntimeIntent.getState().reset();
    useProviderRuntimeIntent.getState().observe("acp");
    vi.mocked(agentChatStartSession).mockClear();
    const { container } = render(<AgentChatPane pane={{ ...pane, thread_id: null, provider: "acp" }} />);
    await act(async () => {});
    expect(agentChatStartSession).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="composer"]')).toHaveAttribute("data-session-awaiting-intent", "true");
  });
  it("starts the same pending thread after its custom instance is selected", async () => {
    useCustomAcp.setState({ selections: {}, bindings: {} });
    useProviderRuntimeIntent.getState().reset();
    useProviderRuntimeIntent.getState().observe("acp");
    vi.mocked(agentChatStartSession).mockClear();
    const { container } = render(<AgentChatPane pane={{ ...pane, thread_id: null, provider: "acp" }} />);
    await act(async () => {});
    const pendingThread = container.querySelector('[data-testid="composer"]')!.getAttribute("data-thread-id")!;
    expect(pendingThread).toMatch(/-acp-/);
    act(() => useCustomAcp.getState().select(pendingThread, "Exact/INSTANCE"));
    await waitFor(() => expect(agentChatStartSession).toHaveBeenCalledWith("pane-1", "acp", expect.objectContaining({ thread_id: pendingThread, model: null, permission_mode: null })));
    expect(useCustomAcp.getState().selections[pendingThread]).toBe("Exact/INSTANCE");
  });
  const paneWithoutThread = { ...pane, thread_id: null };

  it("does not launch a provider until its restored pane is interacted with", async () => {
    useProviderRuntimeIntent.getState().reset();
    vi.mocked(agentChatStartSession).mockClear();
    vi.mocked(agentChatStartSession).mockResolvedValue("thread-started");

    const { container } = render(<AgentChatPane pane={paneWithoutThread} />);
    await act(async () => {});
    await act(async () => Promise.resolve());
    expect(agentChatStartSession).not.toHaveBeenCalled();

    fireEvent.pointerDown(container.firstElementChild!);
    await waitFor(() => expect(agentChatStartSession).toHaveBeenCalledTimes(1));
  });

  it("invites input instead of claiming a session is starting while gated", async () => {
    useProviderRuntimeIntent.getState().reset();
    vi.mocked(agentChatStartSession).mockClear();
    vi.mocked(agentChatStartSession).mockImplementationOnce(
      () => new Promise<string>(() => {}),
    );

    const { container } = render(<AgentChatPane pane={paneWithoutThread} />);
    await act(async () => {});
    await act(async () => Promise.resolve());
    const composer = container.querySelector('[data-testid="composer"]')!;
    expect(composer.getAttribute("data-session-ready")).toBe("false");
    expect(composer.getAttribute("data-session-awaiting-intent")).toBe("true");

    fireEvent.pointerDown(container.firstElementChild!);
    await waitFor(() => expect(agentChatStartSession).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(composer.getAttribute("data-session-awaiting-intent")).toBe("false"),
    );
  });

  it("starts immediately when the pane was launched with explicit intent", async () => {
    useProviderRuntimeIntent.getState().reset();
    vi.mocked(agentChatStartSession).mockClear();
    vi.mocked(agentChatStartSession).mockResolvedValue("thread-started");

    useProviderRuntimeIntent.getState().observe("claude");
    render(<AgentChatPane pane={paneWithoutThread} />);
    await act(async () => {});
    await waitFor(() => expect(agentChatStartSession).toHaveBeenCalledTimes(1));
  });

  it("uses the selected workspace chat model and effort at launch and in the picker", async () => {
    const settings = useSettingsStore.getState().settings;
    useSettingsStore.setState({ settings: {
      "chat.default_provider": "claude", "chat.default_model": "opus", "chat.default_effort": "high",
    } });
    try {
      vi.mocked(agentChatStartSession).mockResolvedValueOnce("chosen-thread");
      render(<AgentChatPane pane={paneWithoutThread} />);
      await waitFor(() => expect(agentChatStartSession).toHaveBeenCalledWith(
        "pane-1", "claude", expect.objectContaining({ model: "opus", effort: "high" }),
      ));
      expect(setModelMock).toHaveBeenCalledWith("chosen-thread", "opus");
      expect(setEffortMock).toHaveBeenCalledWith("chosen-thread", "high");
    } finally {
      useSettingsStore.setState({ settings });
    }
  });

  it("preserves text typed while the intent-started session is resolving", async () => {
    useProviderRuntimeIntent.getState().reset();
    vi.mocked(agentChatStartSession).mockClear();
    setInputDraftMock.mockClear();
    let resolveStart!: (threadId: string) => void;
    vi.mocked(agentChatStartSession).mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveStart = resolve;
        }),
    );

    const { container } = render(<AgentChatPane pane={paneWithoutThread} />);
    await act(async () => {});
    fireEvent.pointerDown(container.firstElementChild!);
    await waitFor(() => expect(agentChatStartSession).toHaveBeenCalledTimes(1));

    const draft = container.querySelector('[data-testid="composer-draft"]')!;
    fireEvent.change(draft, { target: { value: "keep my first keystrokes" } });
    expect(draft).toHaveValue("keep my first keystrokes");
    expect(setInputDraftMock).not.toHaveBeenCalled();

    await act(async () => resolveStart("thread-started"));
    await waitFor(() =>
      expect(setInputDraftMock).toHaveBeenCalledWith(
        "thread-started",
        "keep my first keystrokes",
      ),
    );
  });
});

describe("AgentChatPane empty-state branch", () => {
  beforeEach(() => {
    currentMessages = [];
    currentThreadsMap = {};
    currentDraftsById = {};
    workspaceIdForPaneOverride = "ws-home";
    vi.mocked(agentChatStartSession).mockClear();
    markDraftPromotedMock.mockClear();
    clearDraftMock.mockClear();
  });

  it("shows a transcript skeleton, not the new-chat landing, while history loads", async () => {
    currentMessages = [];
    let finishRead: (rows: never[]) => void = () => {};
    vi.mocked(agentChatListMessagesAfter).mockImplementationOnce(
      () => new Promise((resolve) => { finishRead = resolve; }),
    );
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    expect(container.querySelector('[data-testid="transcript-skeleton"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="home-landing"]')).toBeNull();

    await act(async () => {
      finishRead([]);
    });
    await waitFor(() =>
      expect(container.querySelector('[data-testid="home-landing"]')).not.toBeNull(),
    );
    expect(container.querySelector('[data-testid="transcript-skeleton"]')).toBeNull();
    expect(container.querySelector('[data-testid="transcript"]')).toBeNull();
  });

  it("changes the composer plate without restyling the transcript on scroll", async () => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    const view = render(<AgentChatPane pane={pane} />);
    const region = (await view.findByTestId("composer")).closest("[data-composer-region]");
    fireEvent.click(view.getByTestId("read-history"));
    expect(region).toHaveAttribute("data-reading-back");
    expect(view.getByTestId("transcript").closest("[data-reading-back]")).toBeNull();
    fireEvent.click(view.getByTestId("follow-tail"));
    expect(region).not.toHaveAttribute("data-reading-back");
  });

  it("skips the composer for plain text deltas but still updates the active draft", async () => {
    const reply = { kind: "assistant_message", id: "m1", seq: 1, turn_id: "t", streaming: true };
    currentMessages = [{ ...reply, text: "One" }];
    currentSliceOverrides = { "thread-x": { streaming: true, model: "seeded", stagedAttachments: [] } };
    const view = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    const draft = view.getByTestId("composer-draft");
    const count = composerRenders;
    for (const text of ["One two", "One two three"]) {
      currentMessages = [{ ...reply, text }];
      view.rerender(<AgentChatPane pane={pane} />);
    }
    expect(composerRenders).toBe(count);

    fireEvent.change(draft, { target: { value: "continue" } });
    expect(setInputDraftMock).toHaveBeenLastCalledWith("thread-x", "continue");
    currentSliceOverrides["thread-x"].inputDraft = "continue";
    view.rerender(<AgentChatPane pane={pane} />);
    expect(draft).toHaveValue("continue");
    expect(composerRenders).toBeGreaterThan(count);
  });

  it("requests composer focus when a local first send swaps in the transcript", async () => {
    currentMessages = [];
    currentSliceOverrides = { "thread-x": { inputDraft: "hello" } };
    const view = render(<AgentChatPane pane={pane} />);
    await act(async () => {});

    fireEvent.click(
      view.container.querySelector('[data-testid="composer-submit"]')!,
    );
    await waitFor(() => {
      expect(
        view.container.querySelector('[data-testid="composer"]'),
      ).toHaveAttribute(
        "data-focus-on-mount",
        "true",
      );
    });

    currentMessages = [{ kind: "user_message", id: "m1" }];
    view.rerender(<AgentChatPane pane={pane} />);

    expect(
      view.container.querySelector('[data-testid="composer"]'),
    ).toHaveAttribute(
      "data-focus-on-mount",
      "true",
    );
  });
});

describe("AgentChatPane source-control preflight", () => {
  beforeEach(() => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentThreadsMap = {};
    currentDraftsById = {};
    workspaceIdForPaneOverride = "ws-home";
    _resetProviderAuthCache();
  });

  it.each([
    ["reports a missing provider CLI as not authenticated", false],
    ["passes a usable CLI through as authenticated", true],
  ])("%s", async (_name, installed) => {
    if (!installed) {
      vi.mocked(checkProviderAuth).mockResolvedValueOnce({
        kind: "github",
        supported: true,
        installed: false,
        authenticated: false,
        operations: NO_OPERATIONS,
        username: null,
      });
    }
    const { container } = render(<AgentChatPane pane={pane} />);
    await waitFor(() => {
      const composer = container.querySelector('[data-testid="composer"]');
      expect(composer?.getAttribute("data-provider-cli-installed")).toBe(String(installed));
      expect(composer?.getAttribute("data-provider-authenticated")).toBe(String(installed));
    });
  });
});

describe("AgentChatPane Continue-run chip (issue #154)", () => {
  beforeEach(async () => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentThreadsMap = {};
    currentDraftsById = {};
    currentSliceOverrides = {};
    workspaceIdForPaneOverride = "ws-home";
    const { agentChatSendTurn } = await import("@/tauri/commands");
    vi.mocked(agentChatSendTurn).mockClear().mockResolvedValue({
      turn_id: "turn-1",
      queued_id: null,
    } as never);
  });

  it("sends a plain 'Continue' turn with NO images (staged attachments left intact)", async () => {
    currentSliceOverrides = {
      "thread-x": { inputDraft: "half-typed next message" },
    };
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    const { agentChatSendTurn } = await import("@/tauri/commands");
    fireEvent.click(
      container.querySelector('[data-testid="composer-continue"]')!,
    );
    await waitFor(() => {
      expect(vi.mocked(agentChatSendTurn)).toHaveBeenCalledTimes(1);
    });
    const [, sendInput] = vi.mocked(agentChatSendTurn).mock.calls[0];
    expect(sendInput.thread_id).toBe("thread-x");
    expect(sendInput.text).toBe("Continue");
    expect(sendInput.images).toEqual([]);
  });
});

describe("AgentChatPane usage-limit row", () => {
  beforeEach(() => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentThreadsMap = {};
    currentDraftsById = {};
    workspaceIdForPaneOverride = "ws-home";
    currentSliceOverrides = {
      "thread-x": {
        interrupted: true,
        usageLimit: {
          provider: "claude",
          resetsAtMs: Date.now() + 60 * 60_000,
          autoResumeAtMs: Date.now() + 61 * 60_000,
          window: "five_hour",
          at: Date.now(),
        },
      },
    };
  });

  it("is the only resume affordance and routes its buttons to the backend", async () => {
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    expect(
      container.querySelector('[data-testid="composer"]')!.getAttribute("data-interrupted"),
    ).toBe("false");
    const commands = await import("@/tauri/commands");
    fireEvent.click(
      container.querySelector('[data-testid="composer-strip-usage-try-now"]')!,
    );
    await waitFor(() =>
      expect(vi.mocked(commands.agentChatResumeAfterUsageLimit)).toHaveBeenCalledWith(
        "claude",
        "thread-x",
      ),
    );
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="composer-strip-usage-cancel"]'),
      ).not.toBeDisabled(),
    );
    fireEvent.click(
      container.querySelector('[data-testid="composer-strip-usage-cancel"]')!,
    );
    await waitFor(() =>
      expect(vi.mocked(commands.agentChatCancelUsageResume)).toHaveBeenCalledWith(
        "claude",
        "thread-x",
      ),
    );
  });
});

describe("AgentChatPane turn revert", () => {
  const checkpoint = {
    thread_id: "thread-x",
    workspace_id: "ws-home",
    repo_path: "/home/user",
    turn_index: 1,
    client_nonce: "nonce-1",
    transcript_cutoff_id: 0,
    ref_name: "refs/codemux/turn-checkpoints/thread-x/1",
    snapshot_commit: "snap",
    head_commit: "head",
    branch: "main",
    created_at: "",
  };

  beforeEach(async () => {
    currentMessages = [
      {
        kind: "user_message",
        id: "m1",
        seq: 0,
        text: "Rename the helper",
        clientNonce: "nonce-1",
      },
    ];
    currentThreadsMap = {};
    currentDraftsById = {};
    currentSliceOverrides = {};
    setInputDraftMock.mockClear();
    const {
      agentChatListMessagesTail,
      agentChatListTurnCheckpoints,
      agentChatRevertTurnCheckpoint,
      agentChatUndoTurnRevert,
    } = await import("@/tauri/commands");
    vi.mocked(agentChatListTurnCheckpoints).mockResolvedValue([checkpoint]);
    vi.mocked(agentChatListMessagesTail).mockResolvedValueOnce({
      rows: [],
      total_rows: 0,
      complete: true,
    } as never);
    vi.mocked(agentChatRevertTurnCheckpoint).mockClear().mockResolvedValue([]);
    vi.mocked(agentChatUndoTurnRevert).mockClear().mockResolvedValue(undefined);
  });

  afterEach(async () => {
    const { agentChatListTurnCheckpoints } = await import("@/tauri/commands");
    vi.mocked(agentChatListTurnCheckpoints).mockResolvedValue([]);
    vi.mocked(toast.success).mockRestore?.();
  });

  it("hands the reverted prompt back to the composer and offers to restore the files", async () => {
    const success = vi.spyOn(toast, "success");
    const { container } = render(<AgentChatPane pane={pane} />);
    const { agentChatRevertTurnCheckpoint, agentChatUndoTurnRevert } =
      await import("@/tauri/commands");
    await waitFor(() => {
      fireEvent.click(container.querySelector('[data-testid="revert-turn"]')!);
      expect(document.querySelector('[data-testid="revert-turn-confirm"]')).not.toBeNull();
    });
    expect(document.body.textContent).toContain("Revert this turn?");
    expect(document.body.textContent).toContain("Your prompt goes back into the composer");

    fireEvent.click(document.querySelector('[data-testid="revert-turn-confirm"]')!);
    await waitFor(() => {
      expect(vi.mocked(agentChatRevertTurnCheckpoint)).toHaveBeenCalledWith("thread-x", 1, true);
    });
    await waitFor(() => {
      expect(setInputDraftMock).toHaveBeenCalledWith("thread-x", "Rename the helper");
    });

    const reverted = success.mock.calls.find(([message]) => message === "Turn reverted");
    expect(reverted?.[1]?.description).toBe("Prompt restored to the composer.");
    const action = reverted?.[1]?.action as
      | { label: string; onClick: (event: { preventDefault: () => void }) => void }
      | undefined;
    expect(action?.label).toBe("Restore files");
    action?.onClick({ preventDefault: vi.fn() });
    await waitFor(() => {
      expect(vi.mocked(agentChatUndoTurnRevert)).toHaveBeenCalledWith("thread-x");
    });
  });

  it("can rewind the conversation and keep the workspace changes", async () => {
    const success = vi.spyOn(toast, "success");
    const { container } = render(<AgentChatPane pane={pane} />);
    const { agentChatRevertTurnCheckpoint, agentChatUndoTurnRevert } =
      await import("@/tauri/commands");
    await waitFor(() => {
      fireEvent.click(container.querySelector('[data-testid="revert-turn"]')!);
      expect(screen.getByRole("alertdialog")).toBeTruthy();
    });
    expect(screen.getByRole<HTMLInputElement>("radio", {
      name: "Rewind conversation and files",
    }).checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", {
      name: "Rewind conversation only (keep file changes)",
    }));
    fireEvent.click(screen.getByRole("button", { name: "Revert turn" }));
    await waitFor(() => {
      expect(vi.mocked(agentChatRevertTurnCheckpoint)).toHaveBeenCalledWith("thread-x", 1, false);
      expect(setInputDraftMock).toHaveBeenCalledWith("thread-x", "Rename the helper");
      expect(success).toHaveBeenCalledWith("Turn reverted", expect.objectContaining({
        description: "Prompt restored to the composer.",
      }));
    });
    expect(success.mock.calls.find(([message]) => message === "Turn reverted")?.[1]?.action).toBeUndefined();
    expect(agentChatUndoTurnRevert).not.toHaveBeenCalled();
  });

  it("keeps the prompt and the undo when the transcript refresh fails", async () => {
    const success = vi.spyOn(toast, "success");
    const error = vi.spyOn(toast, "error");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { container } = render(<AgentChatPane pane={pane} />);
    const { agentChatListMessagesAfter } = await import("@/tauri/commands");
    await waitFor(() => {
      fireEvent.click(container.querySelector('[data-testid="revert-turn"]')!);
      expect(document.querySelector('[data-testid="revert-turn-confirm"]')).not.toBeNull();
    });
    vi.mocked(agentChatListMessagesAfter).mockRejectedValueOnce(new Error("ipc down"));

    fireEvent.click(document.querySelector('[data-testid="revert-turn-confirm"]')!);
    await waitFor(() => {
      expect(setInputDraftMock).toHaveBeenCalledWith("thread-x", "Rename the helper");
    });
    const reverted = success.mock.calls.find(([message]) => message === "Turn reverted");
    expect((reverted?.[1]?.action as { label: string } | undefined)?.label).toBe(
      "Restore files",
    );
    expect(error.mock.calls.some(([message]) => message === "Could not revert turn")).toBe(
      false,
    );
    error.mockRestore();
    warn.mockRestore();
  });
});

describe("AgentChatPane new-turn scroll contract (send anchor)", () => {
  const anchorNonce = (container: HTMLElement) =>
    container
      .querySelector('[data-testid="transcript"]')!
      .getAttribute("data-send-anchor-nonce");
  const anchorClientNonce = (container: HTMLElement) =>
    container
      .querySelector('[data-testid="transcript"]')!
      .getAttribute("data-send-anchor-client-nonce");

  beforeEach(async () => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentThreadsMap = {};
    currentDraftsById = {};
    currentSliceOverrides = { "thread-x": { inputDraft: "hello there" } };
    workspaceIdForPaneOverride = "ws-home";
    appendUserMessageMock.mockClear();
    setInputDraftMock.mockClear();
    const { agentChatCancelQueuedTurn, agentChatSendTurn } = await import(
      "@/tauri/commands"
    );
    vi.mocked(agentChatCancelQueuedTurn).mockClear().mockResolvedValue(true);
    vi.mocked(agentChatSendTurn).mockClear().mockResolvedValue({
      turn_id: "turn-1",
      queued_id: null,
    } as never);
  });

  it("anchors the exact bubble it appended, and reports it to the transcript", async () => {
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    expect(anchorNonce(container)).toBe("");

    fireEvent.click(container.querySelector('[data-testid="composer-submit"]')!);
    const { agentChatSendTurn } = await import("@/tauri/commands");
    await waitFor(() => {
      expect(vi.mocked(agentChatSendTurn)).toHaveBeenCalledTimes(1);
    });

    const [, sendInput] = vi.mocked(agentChatSendTurn).mock.calls[0];
    await waitFor(() => {
      expect(anchorClientNonce(container)).toBe(sendInput.client_nonce);
    });
    expect(anchorClientNonce(container)).not.toBe("");
    expect(anchorNonce(container)).toBe("1");
  });

  it("settles the optimistic spinner when a profile queues an otherwise idle chat", async () => {
    const { agentChatSendTurn } = await import("@/tauri/commands");
    vi.mocked(agentChatSendTurn).mockResolvedValue({turn_id:"", queued_id:"profile-queue"});
    const { container } = render(<AgentChatPane pane={{...pane,provider:"hermes"}} />);
    await act(async () => {});
    fireEvent.click(container.querySelector('[data-testid="composer-submit"]')!);
    await waitFor(() => expect(agentChatSendTurn).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(container.querySelector('[data-testid="transcript"]')).toHaveAttribute("data-streaming", "false"));
  });

  it("gives the one-click Continue run the same contract", async () => {
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(
      container.querySelector('[data-testid="composer-continue"]')!,
    );
    const { agentChatSendTurn } = await import("@/tauri/commands");
    await waitFor(() => {
      expect(vi.mocked(agentChatSendTurn)).toHaveBeenCalledTimes(1);
    });
    const [, sendInput] = vi.mocked(agentChatSendTurn).mock.calls[0];
    await waitFor(() => {
      expect(anchorClientNonce(container)).toBe(sendInput.client_nonce);
    });
  });

  it("clears the anchor on a failed send, and issues a fresh nonce per send so two identical prompts are two intents", async () => {
    const { agentChatSendTurn } = await import("@/tauri/commands");
    vi.mocked(agentChatSendTurn)
      .mockRejectedValueOnce(new Error("boom") as never)
      .mockResolvedValue({ turn_id: "turn-1", queued_id: null } as never);

    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(container.querySelector('[data-testid="composer-submit"]')!);
    await waitFor(() => expect(vi.mocked(agentChatSendTurn)).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(anchorNonce(container)).toBe(""));
    expect(anchorClientNonce(container)).toBe("");

    fireEvent.click(container.querySelector('[data-testid="composer-submit"]')!);
    await waitFor(() => expect(anchorNonce(container)).toBe("2"));
  });

  it("keeps text typed while a failed send was in flight", async () => {
    const { agentChatSendTurn } = await import("@/tauri/commands");
    vi.mocked(agentChatSendTurn).mockImplementationOnce(async () => {
      currentSliceOverrides = { "thread-x": { inputDraft: "typed meanwhile" } };
      throw new Error("boom");
    });
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(container.querySelector('[data-testid="composer-submit"]')!);
    await waitFor(() => {
      expect(setInputDraftMock).toHaveBeenCalledWith(
        "thread-x",
        "hello there\ntyped meanwhile",
      );
    });
  });

  it("anchors a queued follow-up dispatched with 'send now'", async () => {
    currentMessages = [
      { kind: "user_message", id: "m1", seq: 0, text: "first" },
      {
        kind: "user_message",
        id: "m2",
        seq: 1,
        text: "queued follow-up",
        clientNonce: "nonce-queued",
        queued: { queuedId: "q-1" },
      },
    ];
    const { container } = render(<TooltipProvider><AgentChatPane pane={pane} /></TooltipProvider>);
    await act(async () => {});
    fireEvent.click(
      container.querySelector('[data-testid="send-queued-now"]')!,
    );
    await waitFor(() => {
      expect(anchorClientNonce(container)).toBe("nonce-queued");
    });
    const { agentChatSendQueuedTurnNow } = await import("@/tauri/commands");
    expect(vi.mocked(agentChatSendQueuedTurnNow)).toHaveBeenCalledWith(
      expect.anything(),
      "thread-x",
      "q-1",
      "interrupt",
    );
  });

  it("clears the anchor when a queued 'send now' dispatch fails", async () => {
    currentMessages = [
      { kind: "user_message", id: "m1", seq: 0, text: "first" },
      {
        kind: "user_message",
        id: "m2",
        seq: 1,
        text: "queued follow-up",
        clientNonce: "nonce-queued",
        queued: { queuedId: "q-1" },
      },
    ];
    const { agentChatSendQueuedTurnNow } = await import("@/tauri/commands");
    vi.mocked(agentChatSendQueuedTurnNow).mockRejectedValueOnce(
      new Error("boom") as never,
    );

    const { container } = render(<TooltipProvider><AgentChatPane pane={pane} /></TooltipProvider>);
    await act(async () => {});
    fireEvent.click(
      container.querySelector('[data-testid="send-queued-now"]')!,
    );
    await waitFor(() => expect(anchorClientNonce(container)).toBe(""));
  });

  it.each([
    ["leaves restoring a cancelled queued message to its cancellation event", true],
    ["does not resurrect an already-dispatched queued message in the composer", false],
  ])("%s", async (_name, cancelled) => {
    const { agentChatCancelQueuedTurn } = await import("@/tauri/commands");
    vi.mocked(agentChatCancelQueuedTurn).mockResolvedValueOnce(cancelled);
    currentSliceOverrides = {
      "thread-x": { inputDraft: "draft already in progress" },
    };
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(container.querySelector('[data-testid="cancel-queued"]')!);

    await waitFor(() => {
      expect(vi.mocked(agentChatCancelQueuedTurn)).toHaveBeenCalledWith(
        expect.anything(),
        "thread-x",
        "q-1",
      );
    });
    expect(setInputDraftMock).not.toHaveBeenCalled();
  });

  it("keeps the anchor when the turn settles", async () => {
    currentSliceOverrides = {
      "thread-x": { inputDraft: "hello there", streaming: true },
    };
    const { container, rerender } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(container.querySelector('[data-testid="composer-submit"]')!);
    await waitFor(() => expect(anchorNonce(container)).toBe("1"));

    currentSliceOverrides = {
      "thread-x": { inputDraft: "hello there", streaming: false },
    };
    rerender(<AgentChatPane pane={pane} />);
    await waitFor(() =>
      expect(container.querySelector('[data-testid="transcript"]')).not.toBeNull(),
    );
    expect(anchorNonce(container)).toBe("1");
  });
});

describe("AgentChatPane subagent drill-in (viewMode swap)", () => {
  const subagentMessage = {
    kind: "subagent_run",
    id: "run-1",
    seq: 1,
    turn_id: "turn-1",
    subagents: [
      {
        id: "sub-1",
        name: "Explore",
        model: "opus · xhigh",
        status: "running",
        items: [],
        toneIndex: 0,
      },
    ],
  };

  beforeEach(() => {
    currentMessages = [{ kind: "user_message", id: "m1", seq: 0 }, subagentMessage];
    currentThreadsMap = {};
    currentDraftsById = {};
    workspaceIdForPaneOverride = "ws-home";
    vi.mocked(agentChatListMessages).mockReset();
    vi.mocked(agentChatListMessages).mockResolvedValue([]);
  });

  it("swaps the transcript for the breadcrumb + read-only drill-in on enter, and Esc returns", async () => {
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});

    expect(container.querySelector('[data-testid="transcript"]')).not.toBeNull();

    fireEvent.click(container.querySelector('[data-testid="enter-subagent"]')!, { ctrlKey: true });

    expect(container.querySelector('[data-testid="transcript"]')).toBeNull();
    expect(container.textContent).toContain("Open parent");
    expect(container.textContent).toContain("Read-only. Message the parent");
    expect(container.textContent).toContain("Explore");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector('[data-testid="transcript"]')).not.toBeNull();
  });

  it("opens the right-panel tab by default and jumps to the spawning card from the main view", async () => {
    const { container, getByRole } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    const spawn = () => container.querySelector('[data-testid="enter-subagent"]')!;
    fireEvent.click(spawn());
    expect(sideChatMocks.setRightPanelTab).toHaveBeenCalledWith(
      "ws-home", "subagent:thread-x:sub-1",
    );
    expect(container.querySelector('[data-testid="transcript"]')).not.toBeNull();

    fireEvent.click(spawn(), { ctrlKey: true });
    expect(container.querySelector('[data-testid="transcript"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer"]')).toBeNull();
    fireEvent.click(getByRole("button", { name: "Open parent" }));
    const transcript = container.querySelector('[data-testid="transcript"]');
    expect(transcript).toHaveAttribute("data-jump-card", subagentMessage.id);
    expect(transcript).toHaveAttribute("data-jump-child", "sub-1");
    expect(container.querySelector('[data-testid="composer"]')).not.toBeNull();
  });

  it("hides the composer's running-subagents strip while drilled into a subagent, and shows it again on Esc", async () => {
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    const runningRow =
      '[data-testid="composer-strip-row"][data-kind="running"]';
    expect(
      container.querySelector(`[data-testid="composer-top-strip"] ${runningRow}`),
    ).not.toBeNull();

    fireEvent.click(container.querySelector('[data-testid="enter-subagent"]')!, { ctrlKey: true });
    expect(container.querySelector('[data-testid="composer-strip"]')).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector(runningRow)).not.toBeNull();
  });

  it("keeps a remote-task failure and its Retry in the strip while drilled in", async () => {
    vi.mocked(onDelegationChanged).mockRejectedValueOnce(new Error("Task listener offline"));
    currentSliceOverrides = { "thread-x": { model: "already-seeded" } };
    const view = render(<AgentChatPane pane={pane} />);
    expect(await view.findByText("Remote task updates paused")).toBeInTheDocument();

    fireEvent.click(view.container.querySelector('[data-testid="enter-subagent"]')!, { ctrlKey: true });
    const rows = view.container.querySelectorAll('[data-testid="composer-strip-row"]');
    expect([...rows].map((row) => row.getAttribute("data-kind"))).toEqual(["error"]);
    fireEvent.click(view.getByRole("button", { name: "Retry remote task updates" }));
    await waitFor(() => expect(view.queryByText("Remote task updates paused")).not.toBeInTheDocument());
    expect(view.container.querySelector('[data-testid="composer-strip"]')).toBeNull();
  });
});

describe("AgentChatPane hydrate-on-mount (cursor resume)", () => {
  const userPayload = JSON.stringify({
    type: "user_message",
    thread_id: "thread-x",
    text: "hello",
  });
  const assistantPayload = JSON.stringify({
    type: "item_completed",
    thread_id: "thread-x",
    turn_id: "turn-1",
    item: { kind: "assistant_text", text: "hi back" },
  });
  const rows = [
    { id: 11, payload: userPayload },
    { id: 12, payload: assistantPayload },
  ];

  beforeEach(() => {
    currentMessages = [];
    currentThreadsMap = {};
    currentDraftsById = {};
    currentSliceOverrides = {};
    workspaceIdForPaneOverride = "ws-home";
    vi.mocked(agentChatListMessagesAfter).mockReset();
    vi.mocked(agentChatListMessagesAfter).mockResolvedValue([]);
    vi.mocked(agentChatTurnActive).mockReset();
    vi.mocked(agentChatTurnActive).mockResolvedValue(false);
    hydrateThreadMock.mockClear();
    applyPayloadsTailMock.mockClear();
  });

  it("recovers a missed reply once when the same pane reconnects during a read", async () => {
    const connection = useRemoteConnectionStore.getState();
    const reads = vi.mocked(agentChatListMessagesAfter);
    currentSliceOverrides["thread-x"] = { lastPersistedEventId: 11 };
    currentMessages = [{ kind: "user_message", id: "m1" }];
    const reply = [rows[1]];
    let finishOldRead!: (value: typeof rows) => void;
    reads.mockReturnValueOnce(new Promise<typeof rows>(resolve => { finishOldRead = resolve; }))
      .mockResolvedValueOnce(reply);
    vi.mocked(agentChatThreadHeadId).mockResolvedValueOnce(12).mockResolvedValueOnce(12);
    connection.setConnected("desk");
    const view = render(<AgentChatPane pane={pane} />);
    try {
      await waitFor(() => expect(reads).toHaveBeenCalledWith("thread-x", 11));
      act(() => connection.setReconnecting("desk"));
      expect(reads).toHaveBeenCalledTimes(1);
      act(() => connection.setConnected("desk"));
      await waitFor(() => expect(applyPayloadsTailMock).toHaveBeenCalledWith(
        "thread-x", reply, { provider: "claude", runLive: false },
      ));
      await act(async () => { finishOldRead(reply); });
      act(() => connection.setConnected("desk"));
      expect(reads.mock.calls).toEqual([["thread-x", 11], ["thread-x", 11]]);
      expect(applyPayloadsTailMock).toHaveBeenCalledTimes(1);
      expect(hydrateThreadMock).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      useRemoteConnectionStore.setState(connection, true);
    }
  });

  it.each([
    ["idle", false, () => vi.mocked(agentChatTurnActive).mockResolvedValue(false)],
    ["active", true, () => vi.mocked(agentChatTurnActive).mockResolvedValue(true)],
    ["rejected", false, () => vi.mocked(agentChatTurnActive).mockRejectedValue(new Error("command unavailable"))],
  ] as const)(
    "hydrates its own thread and provider on mount (liveness probe %s)",
    async (_label, runLive, arrangeProbe) => {
      currentMessages = [{ kind: "user_message", id: "m1" }];
      vi.mocked(agentChatListMessagesAfter).mockResolvedValue(rows);
      arrangeProbe();
      render(<AgentChatPane pane={pane} />);
      await waitFor(() => {
        expect(hydrateThreadMock).toHaveBeenCalledWith("thread-x", rows, {
          runLive,
          provider: "claude",
        });
      });
      expect(agentChatListMessagesAfter).toHaveBeenCalledWith("thread-x", null);
      expect(applyPayloadsTailMock).not.toHaveBeenCalled();
    },
  );
});

describe("AgentChatPane session-start marker wiring (D2)", () => {
  function makeSessionRecord(overrides: {
    thread_id: string;
    created_at: string;
  }): AgentChatSessionRecord {
    return {
      thread_id: overrides.thread_id,
      sdk_session_id: "sdk-1",
      workspace_id: "ws-home",
      cwd: "/home/user",
      provider: "claude",
      title: "Chat",
      created_at: overrides.created_at,
      last_active_at: overrides.created_at,
      model: null,
      effort: null,
      context_window: null,
      permission_mode: null,
    };
  }

  beforeEach(() => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentThreadsMap = {};
    currentDraftsById = {};
    workspaceIdForPaneOverride = "ws-home";
    vi.mocked(agentChatListMessages).mockReset();
    vi.mocked(agentChatListMessages).mockResolvedValue([]);
    vi.mocked(agentChatListSessions).mockReset();
    vi.mocked(agentChatListSessions).mockResolvedValue([]);
  });

  it("passes the matching session's parsed created_at through to the transcript", async () => {
    const createdAt = "2026-07-03T14:52:00Z";
    vi.mocked(agentChatListSessions).mockResolvedValue([
      makeSessionRecord({ thread_id: "thread-x", created_at: createdAt }),
    ]);
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await waitFor(() => {
      expect(vi.mocked(agentChatListSessions)).toHaveBeenCalledWith(
        "ws-home",
        "/home/user",
      );
    });
    await waitFor(() => {
      const transcript = container.querySelector('[data-testid="transcript"]');
      expect(transcript?.getAttribute("data-session-started-at")).toBe(
        String(Date.parse(createdAt)),
      );
    });
  });

  it.each([
    ["no record matches the thread", "some-other-thread", "2026-07-03T14:52:00Z"],
    ["the created_at is unparseable", "thread-x", "not-a-date"],
  ])("falls back to the plain divider (no timestamp) when %s", async (_name, threadId, createdAt) => {
    vi.mocked(agentChatListSessions).mockResolvedValue([
      makeSessionRecord({ thread_id: threadId, created_at: createdAt }),
    ]);
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await waitFor(() => {
      expect(vi.mocked(agentChatListSessions)).toHaveBeenCalled();
    });
    const transcript = container.querySelector('[data-testid="transcript"]');
    expect(transcript?.getAttribute("data-session-started-at")).toBe("");
  });
});

describe("AgentChatPane Stage C race fix", () => {
  const paneNoThread = {
    kind: "agent_chat" as const,
    pane_id: "pane-new",
    title: "Chat",
    thread_id: null,
    provider: "claude" as const,
    cwd: "/home/user",
  };

  beforeEach(() => {
    currentMessages = [];
    currentThreadsMap = {};
    currentDraftsById = {};
    workspaceIdForPaneOverride = "ws-home";
    vi.mocked(agentChatStartSession).mockClear();
  });

  it("adopts a promoted draft's thread_id when pane.thread_id is null, and does NOT start a fresh session", async () => {
    // Simulate the race window: pane created but start_session's
    // state emit hasn't landed yet, so `pane.thread_id` is still
    // null. A promoted draft claims this workspace and carries the
    // pre-minted thread id that materialize already seeded.
    currentDraftsById = {
      "draft-1": {
        draftId: "draft-1",
        threadId: "draft-thread-42",
        // paneId must match `paneNoThread.pane_id` — the selector is
        // pane-scoped (not just workspace-scoped) so a fresh second
        // pane in the same workspace doesn't accidentally adopt the
        // first pane's draft.
        promotedTo: { workspaceId: "ws-home", paneId: "pane-new" },
      },
    };
    currentThreadsMap = {
      "draft-thread-42": [{ kind: "user_message", id: "m1", text: "hello" }],
    };

    const { container } = render(<AgentChatPane pane={paneNoThread} />);
    await act(async () => {});

    const transcript = container.querySelector(
      '[data-testid="transcript"]',
    ) as HTMLElement | null;
    expect(transcript).not.toBeNull();
    expect(transcript!.getAttribute("data-message-count")).toBe("1");
    expect(agentChatStartSession).not.toHaveBeenCalled();
  });

  it("requests focus for the composer mounted from a promoted draft", async () => {
    useRealComposer = true;
    currentDraftsById = {
      "draft-1": {
        draftId: "draft-1",
        threadId: "draft-thread-42",
        promotedTo: { workspaceId: "ws-home", paneId: "pane-new" },
      },
    };
    currentThreadsMap = {
      "draft-thread-42": [{ kind: "user_message", id: "m1", text: "hello" }],
    };

    const { container } = render(<TooltipProvider><AgentChatPane pane={paneNoThread} /></TooltipProvider>);
    await waitFor(() => expect(container.querySelector("textarea")).toHaveFocus());
    await act(async () => {});
    expect(container.querySelector("textarea")).toHaveFocus();
  });

  it("recovers a materialised draft whose session start failed even though the pane is already bound to its thread", async () => {
    currentDraftsById = {
      "draft-1": {
        draftId: "draft-1",
        threadId: "draft-thread-42",
        promotedTo: null,
        materializedTo: {
          workspaceId: "ws-home",
          paneId: "pane-new",
          threadId: "draft-thread-42",
        },
      },
    };
    currentThreadsMap = {
      "draft-thread-42": [{ kind: "user_message", id: "m1", text: "hello" }],
    };
    vi.mocked(agentChatStartSession).mockResolvedValueOnce("draft-thread-42");

    render(
      <AgentChatPane
        pane={{ ...paneNoThread, thread_id: "draft-thread-42" }}
      />,
    );
    await act(async () => {});

    await waitFor(() =>
      expect(agentChatStartSession).toHaveBeenCalledTimes(1),
    );
    expect(agentChatStartSession).toHaveBeenCalledWith(
      "pane-new",
      "claude",
      expect.objectContaining({ thread_id: "draft-thread-42" }),
      "draft-thread-42",
    );
    await waitFor(() =>
      expect(markDraftPromotedMock).toHaveBeenCalledWith("draft-1", {
        workspaceId: "ws-home",
        paneId: "pane-new",
        threadId: "draft-thread-42",
      }),
    );
  });

  it("adopts the bound thread when session start reports pane_already_bound instead of starting or toasting", async () => {
    currentDraftsById = {};
    currentThreadsMap = {
      "thread-winner": [{ kind: "user_message", id: "m1", text: "hello" }],
    };
    const errorToast = vi
      .spyOn(toast, "error")
      .mockImplementation(() => "" as unknown as string | number);
    vi.mocked(agentChatStartSession).mockRejectedValueOnce(
      JSON.stringify({
        kind: "pane_already_bound",
        pane_id: "pane-new",
        thread_id: "thread-winner",
        provider: "claude",
      }),
    );

    const { container } = render(<AgentChatPane pane={paneNoThread} />);
    await act(async () => {});

    // The claim was attempted exactly once and never retried.
    await waitFor(() =>
      expect(agentChatStartSession).toHaveBeenCalledTimes(1),
    );
    await waitFor(() => {
      const transcript = container.querySelector(
        '[data-testid="transcript"]',
      ) as HTMLElement | null;
      expect(transcript).not.toBeNull();
      expect(transcript!.getAttribute("data-message-count")).toBe("1");
    });
    expect(agentChatStartSession).toHaveBeenCalledTimes(1);
    expect(errorToast).not.toHaveBeenCalled();
    errorToast.mockRestore();
  });

  it("syncs local threadId state when pane.thread_id transitions from null to set after mount", async () => {
    currentDraftsById = {};
    const { rerender, container } = render(
      <AgentChatPane pane={paneNoThread} />,
    );
    await act(async () => {});
    expect(agentChatStartSession).toHaveBeenCalledTimes(1);

    currentThreadsMap = {
      "thread-late-arrival": [{ kind: "user_message", id: "m1" }],
    };
    rerender(
      <AgentChatPane pane={{ ...paneNoThread, thread_id: "thread-late-arrival" }} />,
    );
    expect(agentChatStartSession).toHaveBeenCalledTimes(1);
    const transcript = container.querySelector(
      '[data-testid="transcript"]',
    ) as HTMLElement | null;
    expect(transcript).not.toBeNull();
    expect(transcript!.getAttribute("data-message-count")).toBe("1");
  });
});

describe("AgentChatPane Thread Scope — the pane's scope is fixed, not chosen", () => {

  function strip(container: HTMLElement) {
    return container.querySelector('[data-testid="below-composer"] [data-testid="composer-context-row"]');
  }

  beforeEach(() => {
    currentMessages = [];
    currentThreadsMap = {};
    currentSliceOverrides = {};
    currentDraftsById = {};
    workspaceIdForPaneOverride = "ws-home";
    setShowNewWorkspaceDialogMock.mockClear();
    setActiveDraftMock.mockClear();
    Object.assign(mockAppState, HOME_APP_STATE);
  });

  function seedProjectWorkspace(
    overrides: Record<string, unknown> = {},
  ) {
    mockAppState.appState = {
      active_workspace_id: "ws-foo",
      workspaces: [
        {
          workspace_id: "ws-foo",
          workspace_type: "standard",
          project_root: "/projects/foo",
          cwd: "/projects/foo",
          ...overrides,
        },
      ],
    };
    workspaceIdForPaneOverride = "ws-foo";
    return {
      ...pane,
      pane_id: "pane-foo",
      thread_id: "thread-x",
      cwd: (overrides.cwd as string) ?? "/projects/foo",
    };
  }

  it("renders NO interactive scope row on an empty thread — only the read-only Context Row", async () => {
    const projectPane = seedProjectWorkspace({ git_branch: "feat/login" });
    const { container } = render(<AgentChatPane pane={projectPane} />);
    await act(async () => {});
    expect(
      container.querySelector('[data-testid="thread-scope-row-stub"]'),
    ).toBeNull();
    const scoped = within(container);
    expect(scoped.getByText("foo")).toBeInTheDocument();
    expect(scoped.getByText("feat/login")).toBeInTheDocument();
    const zone1 = container.querySelector('[data-testid="zone1"]');
    expect(zone1!.childElementCount).toBe(0);
    expect(strip(container)).not.toBeNull();
  });

  it("drops the strip once the conversation has messages — the details card carries the workspace from then on", async () => {
    const projectPane = seedProjectWorkspace({ git_branch: "feat/login" });
    currentMessages = [{ kind: "user_message", id: "m1" }];
    const { container } = render(<AgentChatPane pane={projectPane} />);
    await act(async () => {});
    expect(strip(container)).toBeNull();
    expect(
      container.querySelector('[data-testid="below-composer"]')!.childElementCount,
    ).toBe(0);
  });

  it("a worktree-backed workspace's extra chat tab gets the same read-only strip (the reported bug)", async () => {
    const wtPane = seedProjectWorkspace({
      cwd: "/worktrees/foo/fix-login",
      git_branch: "fix-login",
    });
    const { container } = render(<AgentChatPane pane={wtPane} />);
    await act(async () => {});
    expect(
      container.querySelector('[data-testid="thread-scope-row-stub"]'),
    ).toBeNull();
    const scoped = within(container);
    expect(scoped.getByText("fix-login")).toBeInTheDocument();
    expect(strip(container)!.querySelector("span[title]")!.getAttribute("title")).toBe(
      "/projects/foo",
    );
  });

  it("home-rooted pane shows Home with no branch and no project picker", async () => {
    Object.assign(mockAppState, HOME_APP_STATE);
    workspaceIdForPaneOverride = "ws-home";
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    const scoped = within(container);
    expect(scoped.getByText("Home")).toBeInTheDocument();
    expect(scoped.queryByText("·")).not.toBeInTheDocument();
    expect(
      container.querySelector('[data-testid="thread-scope-row-stub"]'),
    ).toBeNull();
  });

  it("first send stays in THIS pane's thread — no worktree, no workspace, no relocation", async () => {
    const projectPane = seedProjectWorkspace({
      cwd: "/worktrees/foo/fix-login",
      git_branch: "fix-login",
    });
    currentSliceOverrides = {
      "thread-x": { inputDraft: "fix the login bug" },
    };
    const {
      activateWorkspace,
      agentChatSendTurn,
      createWorktreeWorkspaceResult,
      generateBranchName,
    } = await import("@/tauri/commands");
    vi.mocked(activateWorkspace).mockClear();
    vi.mocked(createWorktreeWorkspaceResult).mockClear();
    vi.mocked(generateBranchName).mockClear();
    vi.mocked(agentChatSendTurn).mockClear().mockResolvedValue({
      turn_id: "turn-1",
      queued_id: null,
    } as never);
    const { container } = render(<AgentChatPane pane={projectPane} />);
    await act(async () => {});
    fireEvent.click(
      container.querySelector('[data-testid="composer-submit"]')!,
    );
    await waitFor(() => {
      expect(vi.mocked(agentChatSendTurn)).toHaveBeenCalledTimes(1);
    });
    const [, sendInput] = vi.mocked(agentChatSendTurn).mock.calls[0];
    expect(sendInput.thread_id).toBe("thread-x");
    // The invariant is "no worktree, no second workspace, no relocation".
    expect(vi.mocked(createWorktreeWorkspaceResult)).not.toHaveBeenCalled();
    expect(vi.mocked(generateBranchName)).not.toHaveBeenCalled();
    expect(vi.mocked(activateWorkspace)).not.toHaveBeenCalled();
  });

  it("names the workspace off the first message, without blocking the send", async () => {
    const projectPane = seedProjectWorkspace({ title: "Workspace 58" });
    currentSliceOverrides = {
      "thread-x": { inputDraft: "fix the login bug" },
    };
    const { agentChatSendTurn, generateWorkspaceTitle, renameWorkspace } =
      await import("@/tauri/commands");
    vi.mocked(generateWorkspaceTitle).mockClear();
    vi.mocked(renameWorkspace).mockClear();
    vi.mocked(agentChatSendTurn).mockClear().mockResolvedValue({
      turn_id: "turn-1",
      queued_id: null,
    } as never);
    const { container } = render(<AgentChatPane pane={projectPane} />);
    await act(async () => {});
    fireEvent.click(
      container.querySelector('[data-testid="composer-submit"]')!,
    );
    await waitFor(() => {
      expect(vi.mocked(agentChatSendTurn)).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(generateWorkspaceTitle).mock.calls[0]?.[0]).toBe(
      "fix the login bug",
    );
    await waitFor(() => {
      expect(vi.mocked(renameWorkspace)).toHaveBeenCalledWith(
        "ws-foo",
        "AI Workspace Title",
      );
    });
  });

  it("names once when two Enter presses land in the same tick", async () => {
    const projectPane = seedProjectWorkspace({ title: "Workspace 58" });
    currentSliceOverrides = {
      "thread-x": { inputDraft: "fix the login bug" },
    };
    const { agentChatSendTurn, generateWorkspaceTitle } = await import(
      "@/tauri/commands"
    );
    vi.mocked(generateWorkspaceTitle).mockClear();
    vi.mocked(agentChatSendTurn).mockClear().mockResolvedValue({
      turn_id: "turn-1",
      queued_id: null,
    } as never);
    const { container } = render(<AgentChatPane pane={projectPane} />);
    await act(async () => {});
    const submit = container.querySelector('[data-testid="composer-submit"]')!;
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() => {
      expect(vi.mocked(agentChatSendTurn)).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(generateWorkspaceTitle)).toHaveBeenCalledTimes(1);
  });

  it("does not clobber a title the user already chose", async () => {
    const projectPane = seedProjectWorkspace({ title: "Payments rewrite" });
    currentSliceOverrides = {
      "thread-x": { inputDraft: "fix the login bug" },
    };
    const { agentChatSendTurn, renameWorkspace } = await import(
      "@/tauri/commands"
    );
    vi.mocked(renameWorkspace).mockClear();
    vi.mocked(agentChatSendTurn).mockClear().mockResolvedValue({
      turn_id: "turn-1",
      queued_id: null,
    } as never);
    const { container } = render(<AgentChatPane pane={projectPane} />);
    await act(async () => {});
    fireEvent.click(
      container.querySelector('[data-testid="composer-submit"]')!,
    );
    await waitFor(() => {
      expect(vi.mocked(agentChatSendTurn)).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(vi.mocked(renameWorkspace)).not.toHaveBeenCalled();
  });

  it("does not name a home-rooted pane from its first message", async () => {
    currentSliceOverrides = {
      "thread-x": { inputDraft: "fix the login bug" },
    };
    const { agentChatSendTurn, generateWorkspaceTitle } = await import(
      "@/tauri/commands"
    );
    vi.mocked(generateWorkspaceTitle).mockClear();
    vi.mocked(agentChatSendTurn).mockClear().mockResolvedValue({
      turn_id: "turn-1",
      queued_id: null,
    } as never);
    const homePane = { ...pane, pane_id: "pane-home", thread_id: "thread-x" };
    const { container } = render(<AgentChatPane pane={homePane} />);
    await act(async () => {});
    fireEvent.click(
      container.querySelector('[data-testid="composer-submit"]')!,
    );
    await waitFor(() => {
      expect(vi.mocked(agentChatSendTurn)).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(generateWorkspaceTitle)).not.toHaveBeenCalled();
  });

  it("renders no strip at all when appState is null (early-boot fallback)", async () => {
    mockAppState.appState = null;
    workspaceIdForPaneOverride = null;
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    expect(container.querySelector('[data-testid="composer"]')).not.toBeNull();
    expect(strip(container)).toBeNull();
  });

  it("falls back to active_workspace_id's project_root when workspaceIdForPane is null", async () => {
    const projectPane = seedProjectWorkspace();
    workspaceIdForPaneOverride = null;
    const { container } = render(<AgentChatPane pane={projectPane} />);
    await act(async () => {});
    expect(within(container).getByText("foo")).toBeInTheDocument();
  });

  it("project_root null on the workspace falls back to cwd", async () => {
    mockAppState.appState = {
      active_workspace_id: "ws-adhoc",
      workspaces: [
        {
          workspace_id: "ws-adhoc",
          workspace_type: "standard",
          project_root: null,
          cwd: "/tmp/adhoc",
        },
      ],
    };
    workspaceIdForPaneOverride = "ws-adhoc";
    const adhocPane = {
      ...pane,
      pane_id: "pane-adhoc",
      thread_id: "thread-x",
      cwd: "/tmp/adhoc",
    };
    const { container } = render(<AgentChatPane pane={adhocPane} />);
    await act(async () => {});
    expect(within(container).getByText("adhoc")).toBeInTheDocument();
  });
});

describe("AgentChatPane mount-seed effect (design F)", () => {
  function makeRecord(
    overrides: Partial<AgentChatSessionRecord> = {},
  ): AgentChatSessionRecord {
    return {
      thread_id: "thread-x",
      sdk_session_id: null,
      workspace_id: "ws-home",
      cwd: "/home/user",
      provider: "claude",
      title: "Chat",
      created_at: "2026-07-03T14:52:00Z",
      last_active_at: "2026-07-03T14:52:00Z",
      model: null,
      effort: null,
      context_window: null,
      permission_mode: null,
      ...overrides,
    };
  }

  beforeEach(() => {
    currentMessages = [];
    currentThreadsMap = {};
    currentDraftsById = {};
    currentSliceOverrides = {};
    workspaceIdForPaneOverride = "ws-home";
    setModelMock.mockClear();
    setEffortMock.mockClear();
    setContextWindowMock.mockClear();
    setServiceTierMock.mockClear();
    setResumeCursorMock.mockClear();
    setPermissionModeMock.mockClear();
    vi.mocked(agentChatStartSession).mockClear();
    vi.mocked(agentChatGetSession).mockReset().mockResolvedValue(null);
    mockAppState.appState = HOME_APP_STATE.appState;
  });
  afterEach(() => {
    cleanup();
  });

  it.each([
    ["claude", "default"],
    ["codex", "gpt-5.4"],
  ] as const)("falls back to the %s provider default when no persisted row exists", async (provider, expected) => {
    render(<AgentChatPane pane={{ ...pane, thread_id: "thread-x", provider }} />);
    await waitFor(() => expect(setModelMock).toHaveBeenCalled());
    expect(agentChatGetSession).toHaveBeenCalledWith("thread-x");
    expect(setModelMock.mock.calls[0]).toEqual(["thread-x", expected]);
  });

  it("seeds model / effort / contextWindow / permissionMode from the record", async () => {
    vi.mocked(agentChatGetSession).mockResolvedValue(
      makeRecord({
        model: "claude-sonnet-4-6",
        effort: "high",
        context_window: "1m",
        permission_mode: "plan",
      }),
    );
    const existingPane = { ...pane, thread_id: "thread-x" };
    render(<AgentChatPane pane={existingPane} />);
    await act(async () => {});
    await waitFor(() =>
      expect(setEffortMock).toHaveBeenCalledWith("thread-x", "high"),
    );
    expect(setModelMock).toHaveBeenCalledWith("thread-x", "claude-sonnet-4-6");
    expect(setContextWindowMock).toHaveBeenCalledWith("thread-x", "1m");
    expect(setPermissionModeMock).toHaveBeenCalledWith("thread-x", "plan");
  });

  it("restores a persisted Codex mode over the legacy Claude slice sentinel", async () => {
    vi.mocked(agentChatGetSession).mockResolvedValue(
      makeRecord({
        provider: "codex",
        model: "gpt-5.4",
        permission_mode: "workspace-write",
      }),
    );
    const codexPane = {
      ...pane,
      thread_id: "thread-x",
      provider: "codex" as const,
    };
    render(<AgentChatPane pane={codexPane} />);
    await act(async () => {});
    await waitFor(() =>
      expect(setPermissionModeMock).toHaveBeenCalledWith(
        "thread-x",
        "workspace-write",
      ),
    );
  });

  it("does not clobber a permission-mode change the user made during the in-flight fetch", async () => {
    currentSliceOverrides = { "thread-x": { permissionMode: "acceptEdits" } };
    vi.mocked(agentChatGetSession).mockResolvedValue(
      makeRecord({ model: "claude-sonnet-4-6", permission_mode: "plan" }),
    );
    const existingPane = { ...pane, thread_id: "thread-x" };
    render(<AgentChatPane pane={existingPane} />);
    await act(async () => {});
    await waitFor(() =>
      expect(setModelMock).toHaveBeenCalledWith(
        "thread-x",
        "claude-sonnet-4-6",
      ),
    );
    expect(setPermissionModeMock).not.toHaveBeenCalledWith("thread-x", "plan");
  });

  it.each([
    ["sdk-abc", { resume: "sdk-abc" }],
    [null, null],
  ])("seeds resumeCursor from sdk_session_id %s", async (sdkSessionId, expected) => {
    vi.mocked(agentChatGetSession).mockResolvedValue(
      makeRecord({ model: "claude-sonnet-4-6", sdk_session_id: sdkSessionId }),
    );
    render(<AgentChatPane pane={{ ...pane, thread_id: "thread-x" }} />);
    await waitFor(() => expect(setResumeCursorMock).toHaveBeenCalled());
    expect(setResumeCursorMock).toHaveBeenCalledWith("thread-x", expected);
  });

  it("seeds the saved Codex catalog key on pane hydration", async () => {
    const key = "b".repeat(64);
    vi.mocked(agentChatGetSession).mockResolvedValue(
      makeRecord({
        provider: "codex",
        sdk_session_id: "native-codex",
        codex_tool_catalog_key: key,
      }),
    );
    render(<AgentChatPane pane={{ ...pane, provider: "codex", thread_id: "thread-x" }} />);
    await waitFor(() => expect(setResumeCursorMock).toHaveBeenCalledWith(
      "thread-x",
      { resume: "native-codex", toolCatalogKey: key },
    ));
  });

  it("does not fetch the session row when there is no thread_id yet", async () => {
    const draftlessPane = {
      ...pane,
      thread_id: null as unknown as string,
    };
    render(<AgentChatPane pane={draftlessPane} />);
    expect(agentChatGetSession).not.toHaveBeenCalled();
  });
});

describe("AgentChatPane picker-config persistence (design G)", () => {
  beforeEach(() => {
    currentMessages = [];
    currentThreadsMap = {};
    currentDraftsById = {};
    currentSliceOverrides = {};
    workspaceIdForPaneOverride = "ws-home";
    vi.mocked(agentChatGetSession).mockReset().mockResolvedValue(null);
    vi.mocked(agentChatUpdateSessionConfig).mockClear();
    mockAppState.appState = HOME_APP_STATE.appState;
  });
  afterEach(() => {
    cleanup();
    useProviderCapabilities.setState({ codex: null, codexError: null, cursor: null, cursorError: null });
  });

  it.each([
    ["model-change", expect.objectContaining({ model: "claude-sonnet-4-6" })],
    ["context-window-change", { context_window: "1m" }],
  ])("persists a %s picker change (fire-and-forget)", async (testId, expected) => {
    const { getByTestId } = render(<AgentChatPane pane={{ ...pane, thread_id: "thread-x" }} />);
    await act(async () => {});
    fireEvent.click(getByTestId(testId));
    await waitFor(() =>
      expect(agentChatUpdateSessionConfig).toHaveBeenCalledWith("thread-x", expected),
    );
  });

  function renderServiceTierPane(provider: "codex" | "cursor", serviceTier = "default") {
    useProviderCapabilities.setState({
      [provider]: {
        models: [{ ...grokModel("fast-model"), supports_fast_mode: true }],
        effort_granularity: "per_turn",
        effort_label_map: {},
        permission_modes: [],
        default_permission_mode: "danger-full-access",
        permission_granularity: "per_session",
      },
    });
    currentSliceOverrides = {
      "thread-x": { model: "fast-model", serviceTier },
    };
    return render(<AgentChatPane pane={{ ...pane, provider }} />);
  }

  it.each(["codex", "cursor"] as const)(
    "applies %s Fast mode only after acceptance without restarting the session",
    async (provider) => {
      let accept!: () => void;
      vi.mocked(agentChatSetServiceTier).mockReset().mockImplementationOnce(
        () => new Promise<void>((resolve) => { accept = resolve; }),
      );
      const { container } = renderServiceTierPane(provider);
      await act(async () => {});
      setServiceTierMock.mockClear();
      vi.mocked(agentChatStopSession).mockClear();
      vi.mocked(agentChatStartSession).mockClear();
      const button = container.querySelector('[data-testid="fast-mode-change"]')!;
      fireEvent.click(button);
      fireEvent.click(button);

      expect(agentChatSetServiceTier).toHaveBeenCalledExactlyOnceWith(provider, "thread-x", "fast");
      expect(setServiceTierMock).not.toHaveBeenCalled();
      await act(async () => accept());
      expect(setServiceTierMock).toHaveBeenCalledExactlyOnceWith("thread-x", "fast");
      expect(agentChatStopSession).not.toHaveBeenCalled();
      expect(agentChatStartSession).not.toHaveBeenCalled();
    },
  );

  it.each(["default", "fast"])(
    "keeps the accepted Fast mode (%s) after rejection and permits retry",
    async (initialServiceTier) => {
      vi.mocked(agentChatSetServiceTier).mockReset()
        .mockRejectedValueOnce("tier unavailable")
        .mockResolvedValue(undefined);
      const errorToast = vi.spyOn(toast, "error").mockImplementation(() => "fast-error");
      try {
        const { container } = renderServiceTierPane("codex", initialServiceTier);
        await act(async () => {});
        setServiceTierMock.mockClear();
        const button = container.querySelector(
          initialServiceTier !== "default" ? '[data-testid="standard-mode-change"]' : '[data-testid="fast-mode-change"]',
        )!;
        fireEvent.click(button);
        await waitFor(() => expect(errorToast).toHaveBeenCalledWith(
          "Failed to set service tier: tier unavailable", expect.objectContaining({ duration: 8000 }),
        ));
        expect(setServiceTierMock).not.toHaveBeenCalled();

        fireEvent.click(button);
        await waitFor(() => expect(setServiceTierMock).toHaveBeenCalledExactlyOnceWith(
          "thread-x", initialServiceTier === "default" ? "fast" : "default",
        ));
      } finally {
        errorToast.mockRestore();
      }
    },
  );
});

const grokPane = { ...pane, provider: "grok" as const };

function grokModel(
  id: string,
  efforts: string[] = ["high", "low"],
  defaultEffort: string | null = efforts[0] ?? null,
): ChatModelInfo {
  return {
    id,
    label: id,
    description: null,
    effort_levels: efforts,
    default_effort: defaultEffort,
    effort_descriptions: {},
    prompt_injected_effort_levels: [],
    context_window_options: [],
    supports_adaptive_thinking: false,
    supports_thinking_toggle: efforts.length > 0,
    supports_fast_mode: false,
    supports_images: false,
    sub_provider: null,
    max_context_tokens: 500_000,
    is_free: false,
  };
}

function seedGrokCapabilities(
  models: ChatModelInfo[] = [grokModel("grok-4.6")],
): void {
  useProviderCapabilities.setState({
    grok: {
      models,
      effort_granularity: "per_turn",
      effort_label_map: {},
      permission_modes: [
        {
          value: "agent",
          label: "Agent",
          description: "Provider-controlled approvals.",
          is_default: true,
        },
      ],
      default_permission_mode: "agent",
      permission_granularity: "per_session",
    },
    grokError: null,
  });
}

describe("AgentChatPane Grok live capability reconciliation", () => {
  beforeEach(() => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentThreadsMap = {};
    currentDraftsById = {};
    currentSliceOverrides = {};
    workspaceIdForPaneOverride = "ws-home";
    vi.mocked(agentChatGetSession).mockReset().mockResolvedValue(null);
    vi.mocked(agentChatSetModel).mockReset().mockResolvedValue(undefined);
    vi.mocked(agentChatRespondToRequest).mockReset().mockResolvedValue(
      undefined,
    );
    vi.mocked(agentChatStartSession)
      .mockReset()
      .mockResolvedValue("thread-x");
    vi.mocked(agentChatStopSession).mockReset().mockResolvedValue(undefined);
    vi.mocked(agentChatSendTurn).mockClear();
    vi.mocked(agentChatSetPermissionMode).mockClear();
    vi.mocked(agentChatUpdateSessionConfig)
      .mockReset()
      .mockResolvedValue(undefined);
    setModelMock.mockReset();
    setEffortMock.mockReset();
    setContextWindowMock.mockReset();
    setServiceTierMock.mockReset();
    setModeMock.mockClear();
    setModePriorMock.mockClear();
    setPermissionModeMock.mockClear();
    seedGrokCapabilities();
  });

  afterEach(() => {
    cleanup();
    useProviderCapabilities.setState({ grok: null, grokError: null });
    vi.mocked(agentChatSetModel).mockReset().mockResolvedValue(undefined);
    vi.mocked(agentChatRespondToRequest).mockReset().mockResolvedValue(
      undefined,
    );
    vi.mocked(agentChatStartSession)
      .mockReset()
      .mockResolvedValue("thread-new");
    vi.mocked(agentChatStopSession).mockReset().mockResolvedValue(undefined);
    vi.mocked(agentChatUpdateSessionConfig)
      .mockReset()
      .mockResolvedValue(undefined);
    setModelMock.mockReset();
    setEffortMock.mockReset();
    setContextWindowMock.mockReset();
    setServiceTierMock.mockReset();
  });

  it("reselects the live model when a retired effort falls back to the advertised default", async () => {
    currentSliceOverrides = {
      "thread-x": { model: "grok-4.6", effort: "retired-effort" },
    };

    render(<AgentChatPane pane={grokPane} />);
    await act(async () => {});

    await waitFor(() =>
      expect(setEffortMock).toHaveBeenCalledWith("thread-x", "high"),
    );
    expect(agentChatUpdateSessionConfig).toHaveBeenCalledWith("thread-x", {
      effort: "high",
    });
    expect(agentChatSetModel).toHaveBeenCalledWith(
      "grok",
      "thread-x",
      "grok-4.6",
    );
  });

  it("keeps a rejected retired-effort reconciliation rolled back after rerender", async () => {
    currentSliceOverrides = {
      "thread-x": { model: "grok-4.6", effort: "retired-effort" },
    };
    setEffortMock.mockImplementation((threadId: string, value: string | null) => {
      currentSliceOverrides[threadId] = {
        ...currentSliceOverrides[threadId],
        effort: value,
      };
    });
    vi.mocked(agentChatSetModel).mockRejectedValueOnce(
      new Error("provider rejected effort reset"),
    );

    const view = render(<AgentChatPane pane={grokPane} />);
    await act(async () => {});
    await waitFor(() =>
      expect(setEffortMock).toHaveBeenLastCalledWith(
        "thread-x",
        "retired-effort",
      ),
    );

    view.rerender(<AgentChatPane pane={grokPane} />);
    await Promise.resolve();

    expect(agentChatSetModel).toHaveBeenCalledTimes(1);
    expect(setEffortMock).toHaveBeenCalledTimes(2);
    expect(setEffortMock).toHaveBeenLastCalledWith(
      "thread-x",
      "retired-effort",
    );
    expect(agentChatUpdateSessionConfig).toHaveBeenLastCalledWith(
      "thread-x",
      { effort: "retired-effort" },
    );
  });

  it("moves a retired model to the first live model with one coherent compatibility patch", async () => {
    currentSliceOverrides = {
      "thread-x": {
        model: "grok-retired",
        effort: "xhigh",
        contextWindow: "1m",
      },
    };
    seedGrokCapabilities([grokModel("grok-future")]);

    render(<AgentChatPane pane={grokPane} />);
    await act(async () => {});

    await waitFor(() =>
      expect(agentChatSetModel).toHaveBeenCalledWith(
        "grok",
        "thread-x",
        "grok-future",
      ),
    );
    expect(setModelMock).toHaveBeenCalledWith("thread-x", "grok-future");
    expect(setEffortMock).toHaveBeenCalledWith("thread-x", "high");
    expect(setContextWindowMock).toHaveBeenCalledWith("thread-x", null);
    expect(agentChatUpdateSessionConfig).toHaveBeenCalledWith("thread-x", {
      model: "grok-future",
      effort: "high",
      context_window: null,
    });
  });

  it("starts a fresh native Grok session for an incompatible model family while preserving the Codemux thread", async () => {
    currentSliceOverrides = {
      "thread-x": {
        model: "grok-4.6",
        effort: "low",
        resumeCursor: { resume: "native-grok-session" },
      },
    };
    seedGrokCapabilities([
      grokModel("grok-4.6"),
      grokModel("grok-future"),
    ]);
    setModelMock.mockImplementation((threadId: string, value: string | null) => {
      currentSliceOverrides[threadId] = {
        ...currentSliceOverrides[threadId],
        model: value,
      };
    });
    vi.mocked(agentChatSetModel).mockRejectedValueOnce(
      new Error("grok_model_restart_required: incompatible agent family"),
    );

    const { getByTestId } = render(<AgentChatPane pane={grokPane} />);
    await act(async () => {});
    fireEvent.click(getByTestId("grok-model-change"));

    await waitFor(() =>
      expect(agentChatStartSession).toHaveBeenCalledWith(
        "pane-1",
        "grok",
        expect.objectContaining({
          thread_id: "thread-x",
          model: "grok-future",
          resume_cursor: null,
          fresh_session: true,
          effort: "low",
        }),
        "thread-x",
      ),
    );
    expect(agentChatStopSession).toHaveBeenCalledWith("grok", "thread-x");
  });

  it("ignores an obsolete incompatible-family rejection after a newer model succeeds", async () => {
    currentSliceOverrides = {
      "thread-x": { model: "grok-4.6", effort: "high" },
    };
    seedGrokCapabilities([
      grokModel("grok-4.6"),
      grokModel("grok-a"),
      grokModel("grok-b"),
    ]);
    setModelMock.mockImplementation((threadId: string, value: string | null) => {
      currentSliceOverrides[threadId] = {
        ...currentSliceOverrides[threadId],
        model: value,
      };
    });
    let rejectFirst!: (reason?: unknown) => void;
    vi.mocked(agentChatSetModel)
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce(undefined);

    const { getByTestId } = render(<AgentChatPane pane={grokPane} />);
    await act(async () => {});
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    vi.mocked(agentChatStartSession).mockClear();
    vi.mocked(agentChatStopSession).mockClear();

    fireEvent.click(getByTestId("grok-model-change-a"));
    fireEvent.click(getByTestId("grok-model-change-b"));
    expect(agentChatSetModel).toHaveBeenNthCalledWith(
      1,
      "grok",
      "thread-x",
      "grok-a",
    );
    expect(agentChatSetModel).toHaveBeenNthCalledWith(
      2,
      "grok",
      "thread-x",
      "grok-b",
    );

    await act(async () => {
      rejectFirst(
        new Error("grok_model_restart_required: incompatible agent family"),
      );
      await Promise.resolve();
    });

    expect(currentSliceOverrides["thread-x"]?.model).toBe("grok-b");
    expect(agentChatStopSession).not.toHaveBeenCalled();
    expect(agentChatStartSession).not.toHaveBeenCalled();
  });

  it("freezes Grok configuration during an active turn", async () => {
    currentSliceOverrides = {
      "thread-x": { model: "grok-4.6", effort: "high", streaming: true },
    };
    seedGrokCapabilities([
      grokModel("grok-4.6"),
      grokModel("grok-future"),
    ]);

    const { getByTestId } = render(<AgentChatPane pane={grokPane} />);
    await act(async () => {});
    expect(getByTestId("composer")).toHaveAttribute(
      "data-configuration-ready",
      "false",
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    vi.mocked(agentChatSetModel).mockClear();
    vi.mocked(agentChatSetPermissionMode).mockClear();
    vi.mocked(agentChatStartSession).mockClear();
    vi.mocked(agentChatStopSession).mockClear();
    setModelMock.mockClear();
    setPermissionModeMock.mockClear();
    setContextWindowMock.mockClear();
    setModeMock.mockClear();

    fireEvent.click(getByTestId("grok-model-change"));
    fireEvent.click(getByTestId("provider-model-change"));
    fireEvent.click(getByTestId("permission-mode-change"));
    fireEvent.click(getByTestId("context-window-change"));
    fireEvent.click(getByTestId("mode-activate-debug"));

    await act(async () => {
      await Promise.resolve();
    });
    expect(agentChatSetModel).not.toHaveBeenCalled();
    expect(agentChatSetPermissionMode).not.toHaveBeenCalled();
    expect(agentChatStopSession).not.toHaveBeenCalled();
    expect(agentChatStartSession).not.toHaveBeenCalled();
    expect(setModelMock).not.toHaveBeenCalled();
    expect(setPermissionModeMock).not.toHaveBeenCalled();
    expect(setContextWindowMock).not.toHaveBeenCalled();
    expect(setModeMock).not.toHaveBeenCalled();
  });

  it("rolls model, effort, context, and persistence back when a live model change fails", async () => {
    currentSliceOverrides = {
      "thread-x": {
        model: "grok-4.6",
        effort: "xhigh",
        contextWindow: "1m",
      },
    };
    const currentModel = {
      ...grokModel("grok-4.6", ["xhigh", "high"], "xhigh"),
      context_window_options: [
        {
          value: "1m",
          label: "1M",
          is_default: true,
          context_window_tokens: 1_000_000,
        },
      ],
    };
    seedGrokCapabilities([
      currentModel,
      grokModel("grok-future", ["high"], "high"),
    ]);
    setModelMock.mockImplementation((threadId: string, value: string | null) => {
      currentSliceOverrides[threadId] = {
        ...currentSliceOverrides[threadId],
        model: value,
      };
    });
    setEffortMock.mockImplementation((threadId: string, value: string | null) => {
      currentSliceOverrides[threadId] = {
        ...currentSliceOverrides[threadId],
        effort: value,
      };
    });
    setContextWindowMock.mockImplementation(
      (threadId: string, value: string | null) => {
        currentSliceOverrides[threadId] = {
          ...currentSliceOverrides[threadId],
          contextWindow: value,
        };
      },
    );
    vi.mocked(agentChatSetModel).mockRejectedValueOnce(
      new Error("provider rejected model"),
    );

    const { getByTestId } = render(<AgentChatPane pane={grokPane} />);
    await act(async () => {});
    fireEvent.click(getByTestId("grok-model-change"));

    await waitFor(() => {
      expect(setModelMock).toHaveBeenLastCalledWith("thread-x", "grok-4.6");
      expect(setEffortMock).toHaveBeenLastCalledWith("thread-x", "xhigh");
      expect(setContextWindowMock).toHaveBeenLastCalledWith(
        "thread-x",
        "1m",
      );
    });
    expect(agentChatUpdateSessionConfig).toHaveBeenLastCalledWith(
      "thread-x",
      {
        model: "grok-4.6",
        effort: "xhigh",
        context_window: "1m",
        service_tier: "default",
      },
    );
  });

  it("rolls the picker back when the restart-required recovery cannot run", async () => {
    currentSliceOverrides = {
      "thread-x": { model: "grok-4.6", effort: "low" },
    };
    seedGrokCapabilities([grokModel("grok-4.6"), grokModel("grok-future")]);
    setModelMock.mockImplementation((threadId: string, value: string | null) => {
      currentSliceOverrides[threadId] = {
        ...currentSliceOverrides[threadId],
        model: value,
      };
    });
    let rejectSetModel!: (reason?: unknown) => void;
    vi.mocked(agentChatSetModel).mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSetModel = reject;
        }),
    );
    vi.mocked(agentChatSwitchProvider).mockImplementationOnce(
      () => new Promise<string>(() => {}),
    );

    const { getByTestId } = render(<AgentChatPane pane={grokPane} />);
    await act(async () => {});
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(getByTestId("grok-model-change"));
    expect(currentSliceOverrides["thread-x"]?.model).toBe("grok-future");
    fireEvent.click(getByTestId("provider-model-change"));
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      rejectSetModel(
        new Error("grok_model_restart_required: incompatible agent family"),
      );
      await Promise.resolve();
    });

    expect(setModelMock).toHaveBeenLastCalledWith("thread-x", "grok-4.6");
    expect(agentChatUpdateSessionConfig).toHaveBeenLastCalledWith("thread-x", {
      model: "grok-4.6",
      effort: "low",
      context_window: null,
      service_tier: "default",
    });
    expect(agentChatStartSession).not.toHaveBeenCalledWith(
      "pane-1",
      "grok",
      expect.objectContaining({ fresh_session: true }),
    );
  });

  it("keeps the existing native permission mode when activating Ask", async () => {
    currentSliceOverrides = {
      "thread-x": { model: "grok-4.6", permissionMode: "agent" },
    };
    const { getByTestId } = render(<AgentChatPane pane={grokPane} />);
    await act(async () => {});

    await act(async () => fireEvent.click(getByTestId("mode-activate-plan")));
    await act(async () => fireEvent.click(getByTestId("mode-activate-ask")));

    expect(agentChatSetPermissionMode).not.toHaveBeenCalled();
    expect(agentChatStartSession).not.toHaveBeenCalled();
    expect(agentChatStopSession).not.toHaveBeenCalled();
    expect(setModeMock).toHaveBeenCalledExactlyOnceWith("thread-x", "ask");
    expect(setPermissionModeMock).not.toHaveBeenCalled();
  });

  it("answers Grok's native plan gate directly without synthetic turns or mode changes", async () => {
    currentSliceOverrides = {
      "thread-x": { model: "grok-4.6", permissionMode: "agent" },
    };
    const { getByTestId } = render(<AgentChatPane pane={grokPane} />);
    await act(async () => {});

    fireEvent.click(getByTestId("accept-plan"));
    await waitFor(() =>
      expect(agentChatRespondToRequest).toHaveBeenCalledWith(
        "grok",
        "thread-x",
        "req-1",
        { decision: "allow" },
      ),
    );
    expect(agentChatSendTurn).not.toHaveBeenCalled();
    expect(agentChatSetPermissionMode).not.toHaveBeenCalled();

    vi.mocked(agentChatRespondToRequest).mockClear();
    fireEvent.click(getByTestId("reject-plan"));
    await waitFor(() =>
      expect(agentChatRespondToRequest).toHaveBeenCalledWith(
        "grok",
        "thread-x",
        "req-1",
        { decision: "deny", message: "Please revise the plan." },
      ),
    );
    expect(agentChatSendTurn).not.toHaveBeenCalled();
    expect(setModeMock).not.toHaveBeenCalled();
  });
});

describe("AgentChatPane Stop preserves its durable thread", () => {
  beforeEach(() => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentThreadsMap = {};
    currentDraftsById = {};
    currentSliceOverrides = {
      "thread-x": { streaming: true },
    };
    workspaceIdForPaneOverride = "ws-home";
    vi.mocked(agentChatInterruptTurn).mockClear().mockResolvedValue(true);
    vi.mocked(agentChatStartSession).mockClear();
    vi.mocked(agentChatStopSession).mockClear().mockResolvedValue(undefined);
  });

  afterEach(() => cleanup());

  it.each(["claude", "codex", "grok", "opencode"] as const)(
    "interrupts %s without stopping, restarting, or replacing the thread",
    async (provider) => {
      applyEventMock.mockClear();
      const { getByTestId } = render(
        <AgentChatPane pane={{ ...pane, provider }} />,
      );
    await act(async () => {});

      fireEvent.click(getByTestId("composer-stop"));

      await waitFor(() =>
        expect(agentChatInterruptTurn).toHaveBeenCalledWith(
          provider,
          "thread-x",
          null,
        ),
      );
      expect(agentChatStopSession).not.toHaveBeenCalled();
      expect(agentChatStartSession).not.toHaveBeenCalled();
      expect(getByTestId("transcript")).toHaveAttribute(
        "data-thread-key",
        "thread-x",
      );
      expect(applyEventMock).not.toHaveBeenCalledWith(
        "thread-x",
        expect.objectContaining({ type: "session_state_changed" }),
      );
    },
  );

  it("blocks a silent restart while the interrupt is still in flight, and allows one once it settles", async () => {
    let releaseInterrupt!: () => void;
    vi.mocked(agentChatInterruptTurn).mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          releaseInterrupt = () => resolve(true);
        }),
    );
    const { getByTestId } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});

    fireEvent.click(getByTestId("composer-stop"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(getByTestId("composer")).toHaveAttribute(
      "data-session-ready",
      "false",
    );

    fireEvent.click(getByTestId("context-window-change"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(agentChatStopSession).not.toHaveBeenCalled();
    expect(agentChatStartSession).not.toHaveBeenCalled();

    await act(async () => {
      releaseInterrupt();
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(getByTestId("composer")).toHaveAttribute(
        "data-session-ready",
        "true",
      ),
    );

    fireEvent.click(getByTestId("context-window-change"));
    await waitFor(() =>
      expect(agentChatStopSession).toHaveBeenCalledWith("claude", "thread-x"),
    );
  });

  it("settles the thread locally when the interrupt reaches no live session", async () => {
    applyEventMock.mockClear();
    vi.mocked(agentChatInterruptTurn).mockClear().mockResolvedValue(false);

    const { getByTestId } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(getByTestId("composer-stop"));

    await waitFor(() => expect(agentChatInterruptTurn).toHaveBeenCalled());
    await waitFor(() =>
      expect(applyEventMock).toHaveBeenCalledWith("thread-x", {
        type: "session_state_changed",
        thread_id: "thread-x",
        status: { status: "ready" },
      }),
    );
  });

  it("does not settle the thread when the interrupt rejects", async () => {
    applyEventMock.mockClear();
    vi.mocked(agentChatInterruptTurn)
      .mockClear()
      .mockRejectedValue(new Error("rpc error: interrupt RPC failed"));

    const { getByTestId } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(getByTestId("composer-stop"));

    await waitFor(() => expect(agentChatInterruptTurn).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(applyEventMock).not.toHaveBeenCalledWith(
      "thread-x",
      expect.objectContaining({ type: "session_state_changed" }),
    );
  });
});

describe("AgentChatPane provider handoff", () => {
  beforeEach(() => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentThreadsMap = {};
    currentDraftsById = {};
    currentSliceOverrides = {
      "thread-x": {
        model: "claude-sonnet-4-6",
        permissionMode: "bypassPermissions",
        resumeCursor: { resume: "claude-sdk-session" },
      },
    };
    workspaceIdForPaneOverride = "ws-home";
    vi.mocked(agentChatGetSession).mockReset().mockResolvedValue(null);
    vi.mocked(agentChatStartSession)
      .mockReset()
      .mockResolvedValue("thread-x");
    vi.mocked(agentChatStopSession)
      .mockReset()
      .mockResolvedValue(undefined);
    vi.mocked(agentChatSwitchProvider)
      .mockReset()
      .mockResolvedValue("thread-x");
    setModelMock.mockClear();
    setEffortMock.mockClear();
    setContextWindowMock.mockClear();
    setResumeCursorMock.mockClear();
    setPermissionModeMock.mockClear();
  });

  afterEach(() => cleanup());

  it("atomically switches a restored pane to the selected provider and model", async () => {
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});

    fireEvent.click(
      container.querySelector('[data-testid="provider-model-change"]')!,
    );

    await waitFor(() =>
      expect(vi.mocked(agentChatSwitchProvider)).toHaveBeenCalledTimes(1),
    );
    expect(vi.mocked(agentChatStopSession)).not.toHaveBeenCalled();
    expect(vi.mocked(agentChatSwitchProvider)).toHaveBeenCalledWith(
      "pane-1",
      expect.objectContaining({ provider: "claude" }),
      "codex",
      expect.objectContaining({
        thread_id: "thread-x",
        cwd: "/home/user",
        model: "gpt-5.4",
        resume_cursor: null,
        permission_mode: "danger-full-access",
        effort: null,
        context_window: null,
      }),
    );
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="composer"]'),
      ).toHaveAttribute("data-provider", "codex"),
    );
    expect(setModelMock).toHaveBeenCalledWith("thread-x", "gpt-5.4");
    expect(setResumeCursorMock).toHaveBeenCalledWith("thread-x", null);
  });

  it("restores the previous provider when the selected provider cannot start", async () => {
    vi.mocked(agentChatSwitchProvider).mockRejectedValueOnce(
      new Error("codex unavailable"),
    );
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});

    fireEvent.click(
      container.querySelector('[data-testid="provider-model-change"]')!,
    );

    await waitFor(() =>
      expect(vi.mocked(agentChatStartSession)).toHaveBeenCalledTimes(1),
    );
    expect(vi.mocked(agentChatStartSession).mock.calls[0]).toEqual([
      "pane-1",
      "claude",
      expect.objectContaining({
        thread_id: "thread-x",
        model: "claude-sonnet-4-6",
        resume_cursor: { resume: "claude-sdk-session" },
        permission_mode: "bypassPermissions",
      }),
      "thread-x",
    ]);
    expect(
      container.querySelector('[data-testid="composer"]'),
    ).toHaveAttribute("data-provider", "claude");
  });

  it("leaves the old provider running when the switch is refused", async () => {
    vi.mocked(agentChatSwitchProvider).mockRejectedValueOnce(
      new Error("provider_switch_refused: Wait for the current turn"),
    );
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});

    fireEvent.click(
      container.querySelector('[data-testid="provider-model-change"]')!,
    );

    await waitFor(() =>
      expect(vi.mocked(agentChatSwitchProvider)).toHaveBeenCalledTimes(1),
    );
    await act(async () => {});
    expect(vi.mocked(agentChatStartSession)).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="composer"]'),
    ).toHaveAttribute("data-provider", "claude");
  });

  it("drops OpenCode's Plan pill when a failed switch rebuilds it in build", async () => {
    vi.mocked(agentChatSwitchProvider).mockRejectedValueOnce(
      new Error("codex unavailable"),
    );
    setModeMock.mockClear();
    currentSliceOverrides = {
      "thread-x": {
        ...currentSliceOverrides["thread-x"],
        mode: "plan",
        modePriorPermissionMode: "bypassPermissions",
      },
    };
    const { container } = render(
      <AgentChatPane pane={{ ...pane, provider: "opencode" }} />,
    );
    await act(async () => {});

    fireEvent.click(
      container.querySelector('[data-testid="provider-model-change"]')!,
    );

    await waitFor(() =>
      expect(vi.mocked(agentChatStartSession)).toHaveBeenCalledTimes(1),
    );
    expect(vi.mocked(agentChatStartSession).mock.calls[0][1]).toBe("opencode");
    expect(setModeMock).toHaveBeenCalledWith("thread-x", "default");
  });
});

// ─────────────────────────────────────────────────────────────────────
// Mode pill removal — the SDK rejects live `setPermissionMode` calls
// that would land on `bypassPermissions` even when the session was
// originally launched with `--dangerously-skip-permissions`. The
// removal handler therefore restores the prior mode via a silent
// session restart instead of the live setter. These tests guard that
// routing decision and the slice cleanup that follows.
// ─────────────────────────────────────────────────────────────────────

describe("AgentChatPane handleModeRemove silent-restart", () => {
  beforeEach(() => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentThreadsMap = {};
    currentDraftsById = {};
    currentSliceOverrides = {};
    workspaceIdForPaneOverride = "ws-home";
    setModeMock.mockClear();
    setModePriorMock.mockClear();
    setPermissionModeMock.mockClear();
    setModelMock.mockClear();
    markRequestResolvedMock.mockClear();
    vi.mocked(agentChatStartSession).mockClear().mockResolvedValue("thread-x");
    vi.mocked(agentChatStopSession).mockClear().mockResolvedValue(undefined);
    vi.mocked(agentChatSetPermissionMode).mockClear().mockResolvedValue(undefined);
  });
  afterEach(() => cleanup());

  it("removing Ask keeps the chat's normal permissions and session", async () => {
    currentSliceOverrides = {
      "thread-x": { mode: "ask", permissionMode: "bypassPermissions" },
    };

    const { getByTestId } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(getByTestId("mode-remove"));

    expect(setModeMock).toHaveBeenCalledWith("thread-x", "default");
    expect(setPermissionModeMock).not.toHaveBeenCalled();
    expect(agentChatSetPermissionMode).not.toHaveBeenCalled();
    expect(agentChatStartSession).not.toHaveBeenCalled();
    expect(agentChatStopSession).not.toHaveBeenCalled();
  });

  it("removing Plan pill with prior 'default' uses the same restart pattern", async () => {
    currentSliceOverrides = {
      "thread-x": {
        mode: "plan",
        modePriorPermissionMode: "default",
        permissionMode: "plan",
        sessionLaunchMode: "plan",
      },
    };

    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    const removeBtn = container.querySelector(
      '[data-testid="mode-remove"]',
    ) as HTMLButtonElement;
    removeBtn.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(agentChatSetPermissionMode).not.toHaveBeenCalled();
    expect(agentChatStartSession).toHaveBeenCalled();
    const startInput = vi.mocked(agentChatStartSession).mock.calls[0][2];
    expect(startInput.permission_mode).toBe("default");
    expect(setPermissionModeMock).toHaveBeenCalledWith("thread-x", "default");
    expect(setModeMock).toHaveBeenCalledWith("thread-x", "default");
  });

  it("OpenCode enters and leaves Plan through the live setter, never a restart", async () => {
    const { container } = render(
      <AgentChatPane pane={{ ...pane, provider: "opencode" }} />,
    );
    await act(async () => {});
    (
      container.querySelector(
        '[data-testid="mode-activate-plan"]',
      ) as HTMLButtonElement
    ).click();
    await waitFor(() =>
      expect(agentChatSetPermissionMode).toHaveBeenCalledWith(
        "opencode",
        "thread-x",
        "plan",
      ),
    );
    await waitFor(() =>
      expect(setModeMock).toHaveBeenCalledWith("thread-x", "plan"),
    );

    cleanup();
    vi.mocked(agentChatSetPermissionMode).mockClear();
    currentSliceOverrides = {
      "thread-x": {
        mode: "plan",
        modePriorPermissionMode: "bypassPermissions",
        permissionMode: "plan",
        sessionLaunchMode: "plan",
      },
    };
    const removed = render(
      <AgentChatPane pane={{ ...pane, provider: "opencode" }} />,
    );
    await act(async () => {});
    (
      removed.container.querySelector(
        '[data-testid="mode-remove"]',
      ) as HTMLButtonElement
    ).click();
    await waitFor(() =>
      expect(agentChatSetPermissionMode).toHaveBeenCalledWith(
        "opencode",
        "thread-x",
        "bypassPermissions",
      ),
    );
    await waitFor(() =>
      expect(setModeMock).toHaveBeenCalledWith("thread-x", "default"),
    );
    expect(agentChatStopSession).not.toHaveBeenCalled();
    expect(agentChatStartSession).not.toHaveBeenCalled();
  });

  it("Codex Plan rides on each send instead of the session", async () => {
    const { agentChatSendTurn } = await import("@/tauri/commands");
    vi.mocked(agentChatSendTurn).mockClear().mockResolvedValue({
      turn_id: "turn-1",
      queued_id: null,
    } as never);
    const codexPane = { ...pane, provider: "codex" as const };
    const activated = render(<AgentChatPane pane={codexPane} />);
    await act(async () => {});
    (
      activated.container.querySelector(
        '[data-testid="mode-activate-plan"]',
      ) as HTMLButtonElement
    ).click();
    await waitFor(() =>
      expect(setModeMock).toHaveBeenCalledWith("thread-x", "plan"),
    );
    cleanup();

    const sendWith = async (mode: "plan" | "ask" | "default") => {
      currentSliceOverrides = {
        "thread-x": { mode, permissionMode: "workspace-write" },
      };
      vi.mocked(agentChatSendTurn).mockClear();
      const { container } = render(<AgentChatPane pane={codexPane} />);
      await act(async () => {});
      fireEvent.click(
        container.querySelector('[data-testid="composer-continue"]')!,
      );
      await waitFor(() =>
        expect(vi.mocked(agentChatSendTurn)).toHaveBeenCalledTimes(1),
      );
      cleanup();
      return vi.mocked(agentChatSendTurn).mock.calls[0][1]
        .permission_mode_override;
    };
    expect(await sendWith("plan")).toBe("plan");
    expect(await sendWith("ask")).toBe("ask");
    expect(await sendWith("default")).toBe("workspace-write");

    currentSliceOverrides = {
      "thread-x": { mode: "plan", permissionMode: "workspace-write" },
    };
    const removed = render(<AgentChatPane pane={codexPane} />);
    await act(async () => {});
    (
      removed.container.querySelector(
        '[data-testid="mode-remove"]',
      ) as HTMLButtonElement
    ).click();
    await waitFor(() =>
      expect(setModeMock).toHaveBeenCalledWith("thread-x", "default"),
    );
    expect(agentChatSetPermissionMode).not.toHaveBeenCalled();
    expect(agentChatStopSession).not.toHaveBeenCalled();
    expect(agentChatStartSession).not.toHaveBeenCalled();
    expect(setPermissionModeMock).not.toHaveBeenCalled();
  });

  describe("leaving Plan through Ask or Debug restores the mode Plan was entered from", () => {
    const liveSlice = () => {
      const patch = (next: SliceOverrides) => {
        currentSliceOverrides = {
          ...currentSliceOverrides,
          "thread-x": { ...currentSliceOverrides["thread-x"], ...next },
        };
      };
      setModeMock.mockImplementation((_id: string, mode: SliceOverrides["mode"]) =>
        patch({ mode }),
      );
      setModePriorMock.mockImplementation((_id: string, prior: string | null) =>
        patch({ modePriorPermissionMode: prior }),
      );
      setPermissionModeMock.mockImplementation((_id: string, permissionMode: string) =>
        patch({ permissionMode }),
      );
    };
    afterEach(() => {
      setModeMock.mockReset();
      setModePriorMock.mockReset();
      setPermissionModeMock.mockReset();
    });
    const click = async (container: HTMLElement, testId: string) => {
      await act(async () => {
        (
          container.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement
        ).click();
      });
    };

    it("OpenCode: Plan → Ask → remove sends the original mode, not plan", async () => {
      currentSliceOverrides = {
        "thread-x": { permissionMode: "bypassPermissions" },
      };
      liveSlice();
      const { container } = render(
        <AgentChatPane pane={{ ...pane, provider: "opencode" }} />,
      );
      await act(async () => {});
      await click(container, "mode-activate-plan");
      await click(container, "mode-activate-ask");
      await click(container, "mode-remove");

      const calls = vi.mocked(agentChatSetPermissionMode).mock.calls;
      expect(calls[calls.length - 1]).toEqual([
        "opencode",
        "thread-x",
        "bypassPermissions",
      ]);
      expect(currentSliceOverrides["thread-x"]?.mode).toBe("default");
      expect(currentSliceOverrides["thread-x"]?.modePriorPermissionMode).toBeNull();
    });

    it("Claude: Plan → Ask → remove relaunches in the original mode", async () => {
      currentSliceOverrides = {
        "thread-x": { permissionMode: "acceptEdits", sessionLaunchMode: "acceptEdits" },
      };
      liveSlice();
      const { container } = render(<AgentChatPane pane={pane} />);
      await act(async () => {});
      await click(container, "mode-activate-plan");
      await click(container, "mode-activate-ask");
      await click(container, "mode-remove");

      await waitFor(() =>
        expect(vi.mocked(agentChatStartSession)).toHaveBeenCalledWith(
          "pane-1",
          "claude",
          expect.objectContaining({ permission_mode: "acceptEdits" }),
          "thread-x",
        ),
      );
      expect(currentSliceOverrides["thread-x"]?.mode).toBe("default");
    });

    it("ignores a second mode change while the first waits on the provider", async () => {
      currentSliceOverrides = {
        "thread-x": {
          mode: "plan",
          modePriorPermissionMode: "bypassPermissions",
          permissionMode: "plan",
        },
      };
      liveSlice();
      let finish: () => void = () => {};
      vi.mocked(agentChatSetPermissionMode).mockImplementationOnce(
        () => new Promise<void>((resolve) => (finish = resolve)),
      );
      const { container } = render(
        <AgentChatPane pane={{ ...pane, provider: "opencode" }} />,
      );
      await act(async () => {});
      await click(container, "mode-activate-debug");
      await click(container, "mode-remove");
      await act(async () => finish());

      expect(vi.mocked(agentChatSetPermissionMode)).toHaveBeenCalledTimes(1);
      expect(currentSliceOverrides["thread-x"]?.mode).toBe("debug");
    });

    it("OpenCode: Ask → Debug keeps the restored chat permissions", async () => {
      currentSliceOverrides = {
        "thread-x": { permissionMode: "bypassPermissions" },
      };
      liveSlice();
      const { container } = render(
        <AgentChatPane pane={{ ...pane, provider: "opencode" }} />,
      );
      await act(async () => {});
      await click(container, "mode-activate-plan");
      await click(container, "mode-activate-ask");
      await click(container, "mode-activate-debug");

      const calls = vi.mocked(agentChatSetPermissionMode).mock.calls;
      expect(calls[calls.length - 1]).toEqual([
        "opencode",
        "thread-x",
        "bypassPermissions",
      ]);
      expect(currentSliceOverrides["thread-x"]?.mode).toBe("debug");
      expect(currentSliceOverrides["thread-x"]?.permissionMode).toBe(
        "bypassPermissions",
      );
    });
  });

  it("activating Debug pill flips slice.mode without an SDK setPermissionMode call", async () => {
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    const activateBtn = container.querySelector(
      '[data-testid="mode-activate-debug"]',
    ) as HTMLButtonElement;
    activateBtn.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(agentChatSetPermissionMode).not.toHaveBeenCalled();
    expect(setModeMock).toHaveBeenCalledWith("thread-x", "debug");
    expect(setPermissionModeMock).not.toHaveBeenCalledWith(
      "thread-x",
      "plan",
    );
  });

  it("activating the Plan pill re-persists the durable permission mode so a restart isn't left plan-locked (finding 6)", async () => {
    vi.mocked(agentChatUpdateSessionConfig).mockClear().mockResolvedValue(
      undefined,
    );
    currentSliceOverrides = { "thread-x": { permissionMode: "acceptEdits" } };
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    const activateBtn = container.querySelector(
      '[data-testid="mode-activate-plan"]',
    ) as HTMLButtonElement;
    activateBtn.click();

    await waitFor(() =>
      expect(agentChatSetPermissionMode).toHaveBeenCalledWith(
        "claude",
        "thread-x",
        "plan",
      ),
    );
    await waitFor(() =>
      expect(agentChatUpdateSessionConfig).toHaveBeenCalledWith("thread-x", {
        permission_mode: "acceptEdits",
      }),
    );
  });

  it("regression guard: handleAcceptPlan still uses the live setPermissionMode (plan → default is allowed by the SDK)", async () => {
    currentSliceOverrides = {
      "thread-x": {
        mode: "plan",
        modePriorPermissionMode: "bypassPermissions",
        permissionMode: "plan",
        sessionLaunchMode: "plan",
      },
    };

    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    const acceptBtn = container.querySelector(
      '[data-testid="accept-plan"]',
    ) as HTMLButtonElement;
    acceptBtn.click();
    await Promise.resolve();
    await Promise.resolve();

    // The accept-plan path deliberately stays on the live setter
    // because the SDK only blocks live transitions TO bypassPermissions
    // — going plan → default is allowed. Routing this through the
    // restart helper would needlessly tear down the session right
    // before the synthetic "Proceed with the plan." turn fires.
    expect(agentChatSetPermissionMode).toHaveBeenCalled();
    const [, , acceptMode] = vi.mocked(agentChatSetPermissionMode).mock.calls[0];
    expect(acceptMode).toBe("default");
    expect(agentChatStartSession).not.toHaveBeenCalled();
    expect(agentChatStopSession).not.toHaveBeenCalled();
  });
});

const cursorPane = { ...pane, provider: "cursor" as const };

function seedCursorCapabilities() {
  useProviderCapabilities.setState({
    cursor: {
      models: [],
      effort_granularity: "per_turn",
      effort_label_map: {},
      permission_modes: [
        {
          value: "ask",
          label: "Ask first",
          description: "Ask before commands or edits that need approval.",
          is_default: false,
        },
        {
          value: "agent",
          label: "Full access",
          description: "Work without approval prompts.",
          is_default: true,
        },
      ],
      default_permission_mode: "agent",
      permission_granularity: "per_turn",
    },
    cursorError: null,
  });
}

describe("AgentChatPane — Cursor per-turn permission + plan accept", () => {
  beforeEach(() => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentThreadsMap = {};
    currentDraftsById = {};
    currentSliceOverrides = {};
    workspaceIdForPaneOverride = "ws-home";
    setModeMock.mockClear();
    setModePriorMock.mockClear();
    setPermissionModeMock.mockClear();
    vi.mocked(agentChatSetPermissionMode).mockClear().mockResolvedValue(
      undefined,
    );
    vi.mocked(agentChatStartSession).mockClear();
    vi.mocked(agentChatStopSession).mockClear();
    vi.mocked(agentChatSendTurn).mockClear();
    vi.mocked(agentChatUpdateSessionConfig).mockClear().mockResolvedValue(
      undefined,
    );
    seedCursorCapabilities();
  });
  afterEach(() => {
    cleanup();
    useProviderCapabilities.setState({ cursor: null, cursorError: null });
  });

  it("pushes a per-turn permission mode onto the LIVE session instead of only persisting it", async () => {
    currentSliceOverrides = {
      "thread-x": { permissionMode: "agent", sessionLaunchMode: "agent" },
    };
    const { container } = render(<AgentChatPane pane={cursorPane} />);
    await act(async () => {});
    (
      container.querySelector(
        '[data-testid="permission-mode-change"]',
      ) as HTMLButtonElement
    ).click();

    await waitFor(() =>
      expect(agentChatSetPermissionMode).toHaveBeenCalledWith(
        "cursor",
        "thread-x",
        "ask",
      ),
    );
    expect(setPermissionModeMock).toHaveBeenCalledWith("thread-x", "ask");
    await waitFor(() =>
      expect(agentChatUpdateSessionConfig).toHaveBeenCalledWith("thread-x", {
        permission_mode: "ask",
      }),
    );
    expect(agentChatStopSession).not.toHaveBeenCalled();
    expect(agentChatStartSession).not.toHaveBeenCalled();
  });

  it("accepting a Cursor plan drops the read-only Plan pill and restores the prior mode", async () => {
    currentSliceOverrides = {
      "thread-x": {
        mode: "plan",
        modePriorPermissionMode: "agent",
        permissionMode: "plan",
        sessionLaunchMode: "plan",
      },
    };
    const { container } = render(<AgentChatPane pane={cursorPane} />);
    await act(async () => {});
    (
      container.querySelector('[data-testid="accept-plan"]') as HTMLButtonElement
    ).click();

    await waitFor(() =>
      expect(agentChatSetPermissionMode).toHaveBeenCalledWith(
        "cursor",
        "thread-x",
        "agent",
      ),
    );
    expect(setModeMock).toHaveBeenCalledWith("thread-x", "default");
    expect(setModePriorMock).toHaveBeenCalledWith("thread-x", null);
    expect(setPermissionModeMock).toHaveBeenCalledWith("thread-x", "agent");
    expect(agentChatStopSession).not.toHaveBeenCalled();
    expect(agentChatSendTurn).not.toHaveBeenCalled();
  });

  it("sanitizes a foreign stashed mode against Cursor's own table", async () => {
    currentSliceOverrides = {
      "thread-x": {
        mode: "plan",
        modePriorPermissionMode: "bypassPermissions",
        permissionMode: "plan",
        sessionLaunchMode: "plan",
      },
    };
    const { container } = render(<AgentChatPane pane={cursorPane} />);
    await act(async () => {});
    (
      container.querySelector('[data-testid="accept-plan"]') as HTMLButtonElement
    ).click();

    await waitFor(() =>
      expect(agentChatSetPermissionMode).toHaveBeenCalledWith(
        "cursor",
        "thread-x",
        "agent",
      ),
    );
  });

  it("keeps the Plan pill when the live mode change fails", async () => {
    vi.mocked(agentChatSetPermissionMode).mockRejectedValueOnce(
      new Error("session gone"),
    );
    currentSliceOverrides = {
      "thread-x": {
        mode: "plan",
        modePriorPermissionMode: "agent",
        permissionMode: "plan",
        sessionLaunchMode: "plan",
      },
    };
    const { container } = render(<AgentChatPane pane={cursorPane} />);
    await act(async () => {});
    (
      container.querySelector('[data-testid="accept-plan"]') as HTMLButtonElement
    ).click();

    await waitFor(() => expect(agentChatSetPermissionMode).toHaveBeenCalled());
    expect(setModeMock).not.toHaveBeenCalledWith("thread-x", "default");
    expect(setModePriorMock).not.toHaveBeenCalledWith("thread-x", null);
  });
});

describe("AgentChatPane Stage 6 — Debug-mode cleanup", () => {
  beforeEach(() => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentThreadsMap = {};
    currentDraftsById = {};
    currentSliceOverrides = {};
    workspaceIdForPaneOverride = "ws-home";
    setModeMock.mockClear();
    setHasDebugActivityMock.mockClear();
    setDebugActivityResolvedMock.mockClear();
    lastDebugExitOpen = false;
    lastDebugExitOnChoose = null;
    vi.mocked(grepCountPattern).mockClear().mockResolvedValue(0);
    vi.mocked(agentChatSendTurn).mockClear().mockResolvedValue({ turn_id: "turn-1", queued_id: null });
  });
  afterEach(() => cleanup());

  it("grep-on-mount searches the workspace project root for CODEMUX_DEBUG; hits flip hasDebugActivity true and mark resolved", async () => {
    vi.mocked(grepCountPattern).mockResolvedValue(3);
    render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await Promise.resolve();
    await Promise.resolve();
    expect(grepCountPattern).toHaveBeenCalledWith(
      "/home/user",
      "CODEMUX_DEBUG",
    );
    expect(setHasDebugActivityMock).toHaveBeenCalledWith("thread-x", true);
    expect(setDebugActivityResolvedMock).toHaveBeenCalledWith(
      "thread-x",
      true,
    );
  });

  it("grep-on-mount failure soft-fails: hasDebugActivity stays false, resolved still flips", async () => {
    vi.mocked(grepCountPattern).mockRejectedValue(new Error("rg missing"));
    render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await Promise.resolve();
    await Promise.resolve();
    expect(setHasDebugActivityMock).toHaveBeenCalledWith("thread-x", false);
    expect(setDebugActivityResolvedMock).toHaveBeenCalledWith(
      "thread-x",
      true,
    );
  });

  it("Debug-pill removal with no detected markers skips the dialog and just flips slice.mode", async () => {
    currentSliceOverrides = {
      "thread-x": {
        mode: "debug",
        hasDebugActivity: false,
        debugActivityResolved: true,
      },
    };
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    const removeBtn = container.querySelector(
      '[data-testid="mode-remove"]',
    ) as HTMLButtonElement;
    removeBtn.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(lastDebugExitOpen).toBe(false);
    expect(setModeMock).toHaveBeenCalledWith("thread-x", "default");
  });

  it("Debug-pill removal with markers opens the exit dialog and pauses on Cancel", async () => {
    currentSliceOverrides = {
      "thread-x": {
        mode: "debug",
        hasDebugActivity: true,
        debugActivityResolved: true,
      },
    };
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    const removeBtn = container.querySelector(
      '[data-testid="mode-remove"]',
    ) as HTMLButtonElement;
    removeBtn.click();
    await Promise.resolve();
    expect(lastDebugExitOpen).toBe(true);
    setModeMock.mockClear();
    lastDebugExitOnChoose?.("cancel");
    await Promise.resolve();
    await Promise.resolve();
    expect(setModeMock).not.toHaveBeenCalledWith("thread-x", "default");
  });

  it("Debug-pill removal — Leave them path drops the pill without firing a cleanup turn", async () => {
    currentSliceOverrides = {
      "thread-x": {
        mode: "debug",
        hasDebugActivity: true,
        debugActivityResolved: true,
      },
    };
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    const removeBtn = container.querySelector(
      '[data-testid="mode-remove"]',
    ) as HTMLButtonElement;
    removeBtn.click();
    await Promise.resolve();
    setModeMock.mockClear();
    lastDebugExitOnChoose?.("leave");
    await Promise.resolve();
    await Promise.resolve();

    expect(setModeMock).toHaveBeenCalledWith("thread-x", "default");
    expect(agentChatSendTurn).not.toHaveBeenCalled();
  });

  it("Debug-pill removal — Remove markers path flips the mode BEFORE firing the cleanup turn, and clears hasDebugActivity", async () => {
    currentSliceOverrides = {
      "thread-x": {
        mode: "debug",
        hasDebugActivity: true,
        debugActivityResolved: true,
      },
    };
    const callOrder: string[] = [];
    setModeMock.mockImplementation((_tid: string, mode: string) => {
      if (mode === "default") callOrder.push("setMode(default)");
    });
    vi.mocked(agentChatSendTurn).mockImplementation(async () => {
      callOrder.push("agentChatSendTurn");
      return { turn_id: "turn-1", queued_id: null };
    });
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    const removeBtn = container.querySelector(
      '[data-testid="mode-remove"]',
    ) as HTMLButtonElement;
    removeBtn.click();
    await Promise.resolve();
    lastDebugExitOnChoose?.("cleanup");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(callOrder).toEqual(["setMode(default)", "agentChatSendTurn"]);
    expect(setModeMock).toHaveBeenCalledWith("thread-x", "default");
    const [, sendInput] = vi.mocked(agentChatSendTurn).mock.calls[0];
    expect(sendInput.text).toContain("CODEMUX_DEBUG");
    expect(setHasDebugActivityMock).toHaveBeenCalledWith("thread-x", false);
    setModeMock.mockReset();
  });

  it("DebugCleanupBanner only renders when mode=debug AND hasDebugActivity AND debugActivityResolved", async () => {
    currentSliceOverrides = {
      "thread-x": {
        mode: "debug",
        hasDebugActivity: true,
        debugActivityResolved: true,
      },
    };
    const { container, rerender } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    expect(
      container.querySelector('[data-testid="debug-cleanup-banner"]'),
    ).not.toBeNull();

    currentSliceOverrides = {
      "thread-x": {
        mode: "debug",
        hasDebugActivity: true,
        debugActivityResolved: false,
      },
    };
    rerender(<AgentChatPane pane={pane} />);
    expect(
      container.querySelector('[data-testid="debug-cleanup-banner"]'),
    ).toBeNull();

    currentSliceOverrides = {
      "thread-x": {
        mode: "debug",
        hasDebugActivity: false,
        debugActivityResolved: true,
      },
    };
    rerender(<AgentChatPane pane={pane} />);
    expect(
      container.querySelector('[data-testid="debug-cleanup-banner"]'),
    ).toBeNull();

    currentSliceOverrides = {
      "thread-x": {
        mode: "default",
        hasDebugActivity: true,
        debugActivityResolved: true,
      },
    };
    rerender(<AgentChatPane pane={pane} />);
    expect(
      container.querySelector('[data-testid="debug-cleanup-banner"]'),
    ).toBeNull();
  });

  it("triggerDebugCleanup is single-fire — clicking the banner twice in the same tick fires only one cleanup turn", async () => {
    currentSliceOverrides = {
      "thread-x": {
        mode: "debug",
        hasDebugActivity: true,
        debugActivityResolved: true,
      },
    };
    const sendDeferred: {
      resolve: ((v: { turn_id: string; queued_id: string | null }) => void) | null;
    } = {
      resolve: null,
    };
    vi.mocked(agentChatSendTurn).mockImplementation(
      () =>
        new Promise<{ turn_id: string; queued_id: string | null }>((resolve) => {
          sendDeferred.resolve = resolve;
        }),
    );
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    const banner = container.querySelector(
      '[data-testid="debug-cleanup-banner"]',
    ) as HTMLButtonElement;
    expect(banner).not.toBeNull();
    banner.click();
    banner.click();
    expect(agentChatSendTurn).toHaveBeenCalledTimes(1);
    sendDeferred.resolve?.({ turn_id: "turn-done", queued_id: null });
  });

  it("grep cancellation: the cancelled-flag cleanup prevents stale slice writes after unmount", async () => {
    const grepDeferred: { resolve: ((v: number) => void) | null } = {
      resolve: null,
    };
    vi.mocked(grepCountPattern).mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          grepDeferred.resolve = resolve;
        }),
    );
    const { unmount } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    setHasDebugActivityMock.mockClear();
    setDebugActivityResolvedMock.mockClear();
    unmount();
    grepDeferred.resolve?.(7);
    await Promise.resolve();
    await Promise.resolve();
    expect(setHasDebugActivityMock).not.toHaveBeenCalled();
    expect(setDebugActivityResolvedMock).not.toHaveBeenCalled();
  });
});

describe("GUI delivery commands", () => {
  beforeEach(() => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentThreadsMap = {};
    currentDraftsById = {};
    workspaceIdForPaneOverride = "ws-home";
    setInputDraftMock.mockClear();
    vi.mocked(agentChatSendTurn).mockClear().mockResolvedValue({ turn_id: "turn-1", queued_id: null });
  });
  it("leaves ordinary follow-ups to Auto without stacking guidance toasts", async () => {
    const success = vi.spyOn(toast, "success");
    vi.mocked(agentChatSendTurn).mockResolvedValueOnce({ turn_id: "turn-1", queued_id: null, steered: true });
    currentSliceOverrides = { "thread-x": { inputDraft: "Use SQLite", streaming: true } };
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(container.querySelector('[data-testid="composer-submit"]')!);
    await waitFor(() => expect(agentChatSendTurn).toHaveBeenCalledOnce());
    expect(vi.mocked(agentChatSendTurn).mock.calls[0][1]).toMatchObject({ delivery: "auto", text: "Use SQLite" });
    expect(success).not.toHaveBeenCalledWith("Guidance accepted", expect.anything());
    success.mockRestore();
  });
  it.each(["auto", "queue", "steer", "interrupt"])("sends /%s as delivery metadata, not provider prompt text", async (delivery) => {
    currentSliceOverrides = { "thread-x": { inputDraft: `/${delivery} Use SQLite` } };
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(container.querySelector('[data-testid="composer-submit"]')!);
    await waitFor(() => expect(agentChatSendTurn).toHaveBeenCalledOnce());
    expect(vi.mocked(agentChatSendTurn).mock.calls[0][1]).toMatchObject({ delivery, text: "Use SQLite", display_text: "Use SQLite" });
  });
  it("restores the complete delivery command on provider rejection", async () => {
    currentSliceOverrides = { "thread-x": { inputDraft: "/steer Use SQLite" } };
    vi.mocked(agentChatSendTurn).mockRejectedValueOnce(new Error("Delivery rejected"));
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(container.querySelector('[data-testid="composer-submit"]')!);
    await waitFor(() => expect(setInputDraftMock).toHaveBeenCalledWith("thread-x", "/steer Use SQLite"));
  });
});


it("refreshes the Codex catalog when startup falls back from a saved tier", async () => {
  vi.mocked(agentChatListMessagesAfter).mockReset().mockResolvedValue([]);
  const refresh = vi.spyOn(useProviderCapabilities.getState(), "refresh").mockResolvedValue();
  try {
    render(<AgentChatPane pane={pane} />);
    const handler = vi.mocked(useAgentChatEvents).mock.lastCall?.[1];
    expect(handler).toBeDefined();
    await act(async () => handler?.({
      thread_id: "thread-x",
      event: {
        type: "runtime_warning", thread_id: "thread-x",
        message: "service-tier-fallback: Saved tier is unavailable; using Standard.",
        original_payload: null,
      },
    }));
    expect(refresh).toHaveBeenCalledWith("codex");
  } finally {
    refresh.mockRestore();
  }
});

describe("AgentChatPane /btw", () => {
  beforeEach(() => {
    sideChatMocks.start.mockReset();
    sideChatMocks.start.mockResolvedValue("side-1");
    vi.mocked(agentChatSendTurn).mockClear();
    setInputDraftMock.mockClear();
  });
  afterEach(() => cleanup());

  async function submit(draft: string, overrides: Partial<typeof pane> = {}) {
    currentMessages = [{ kind: "user_message", id: "m1", seq: 1, source_event_id: 7 }];
    currentSliceOverrides = { "thread-x": { inputDraft: draft } };
    const view = render(<AgentChatPane pane={{ ...pane, ...overrides }} />);
    await act(async () => {});
    fireEvent.click(view.container.querySelector('[data-testid="composer-submit"]')!);
    await act(async () => {});
    return view;
  }

  it("asks a side chat and never sends the question to the main session", async () => {
    await submit("/btw what does the retry loop do?");
    expect(sideChatMocks.start).toHaveBeenCalledWith({
      threadId: "thread-x",
      workspaceId: "ws-home",
      provider: "claude",
      question: "what does the retry loop do?",
    });
    expect(sideChatMocks.setRightPanelTab).toHaveBeenCalledWith("ws-home", "side-chat");
    expect(agentChatSendTurn).not.toHaveBeenCalled();
    expect(setInputDraftMock).toHaveBeenCalledWith("thread-x", "");
  });

  it("refuses staged attachments instead of dropping them, keeping the draft", async () => {
    const error = vi.spyOn(toast, "error");
    currentMessages = [{ kind: "user_message", id: "m1", seq: 1, source_event_id: 7 }];
    currentSliceOverrides = { "thread-x": {
      inputDraft: "/btw what is in this screenshot?",
      stagedAttachments: [{ id: "img", kind: "image", ref: "shot.png", metadata: { label: "shot.png" } }],
    } };
    const view = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(view.container.querySelector('[data-testid="composer-submit"]')!);
    await act(async () => {});
    expect(sideChatMocks.start).not.toHaveBeenCalled();
    expect(agentChatSendTurn).not.toHaveBeenCalled();
    expect(setInputDraftMock).not.toHaveBeenCalledWith("thread-x", "");
    expect(error).toHaveBeenCalledWith("Side chats can't take attachments yet", expect.objectContaining({
      description: "Remove the attachments or send this as a normal message.",
    }));
    error.mockRestore();
  });

  it("refuses unsupported providers and keeps the draft", async () => {
    await submit("/btw anything", { provider: "grok" as never });
    expect(sideChatMocks.start).not.toHaveBeenCalled();
    expect(agentChatSendTurn).not.toHaveBeenCalled();
    expect(setInputDraftMock).not.toHaveBeenCalledWith("thread-x", "");
  });
});

describe("AgentChatPane /workflow", () => {
  beforeEach(() => {
    workflowMocks.launch.mockReset();
    workflowMocks.launch.mockResolvedValue({ id: "run-1" });
    workflowMocks.available = true;
    vi.mocked(agentChatSendTurn).mockClear();
    setInputDraftMock.mockClear();
  });
  afterEach(() => cleanup());

  async function submit(draft: string) {
    currentMessages = [{ kind: "user_message", id: "m1", seq: 1, source_event_id: 7 }];
    currentSliceOverrides = { "thread-x": { inputDraft: draft } };
    const view = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(view.container.querySelector('[data-testid="composer-submit"]')!);
    await act(async () => {});
    return view;
  }

  it("starts a workflow beside the chat instead of sending a provider turn", async () => {
    await submit("/workflow  review the auth module");
    await waitFor(() => expect(workflowMocks.launch).toHaveBeenCalledOnce());
    expect(workflowMocks.launch.mock.calls[0][0]).toMatchObject({ threadId: "thread-x", goal: "review the auth module", anchorEventId: 7 });
    await waitFor(() => expect(setInputDraftMock).toHaveBeenCalledWith("thread-x", ""));
    expect(agentChatSendTurn).not.toHaveBeenCalled();
  });

  it("keeps the draft and sends nothing when the goal is missing or workflows are unavailable", async () => {
    await submit("/workflow");
    workflowMocks.available = false;
    cleanup();
    await submit("/workflow review auth");
    expect(workflowMocks.launch).not.toHaveBeenCalled();
    expect(agentChatSendTurn).not.toHaveBeenCalled();
    expect(setInputDraftMock).not.toHaveBeenCalledWith("thread-x", "");
  });

  it("passes resolved attachments to the workflow as context", async () => {
    currentMessages = [];
    currentSliceOverrides = { "thread-x": {
      inputDraft: "/workflow review @auth.ts",
      stagedAttachments: [{ id: "a1", kind: "file", ref: "/repo/auth.ts", metadata: { label: "auth.ts" }, resolvedContent: "export const auth = 1;" }],
    } };
    const view = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(view.container.querySelector('[data-testid="composer-submit"]')!);
    await waitFor(() => expect(workflowMocks.launch).toHaveBeenCalledOnce());
    const input = workflowMocks.launch.mock.calls[0][0];
    expect(input.goal).toBe("review @auth.ts");
    expect(input.context).toContain("export const auth = 1;");
  });

  it.each([
    ["image attachments", "/workflow review this screenshot", { id: "img", kind: "image", ref: "shot.png", metadata: { label: "shot.png" } }],
    ["an attachment that is still loading instead of dropping it", "/workflow review @!509", { id: "pr", kind: "pr", ref: "!509", metadata: { label: "#509", isLoading: true, fetchedAt: Date.now() } }],
  ])("refuses %s and keeps the draft", async (_name, inputDraft, attachment) => {
    currentMessages = [];
    currentSliceOverrides = { "thread-x": { inputDraft, stagedAttachments: [attachment] } };
    const view = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(view.container.querySelector('[data-testid="composer-submit"]')!);
    await act(async () => {});
    expect(workflowMocks.launch).not.toHaveBeenCalled();
    expect(agentChatSendTurn).not.toHaveBeenCalled();
    expect(setInputDraftMock).not.toHaveBeenCalledWith("thread-x", "");
  });

  it("keeps the draft when the workflow cannot start", async () => {
    workflowMocks.launch.mockRejectedValue(new Error("Grok can't run workflows here"));
    await submit("/workflow review auth");
    await waitFor(() => expect(workflowMocks.launch).toHaveBeenCalledOnce());
    await act(async () => {});
    expect(setInputDraftMock).not.toHaveBeenCalledWith("thread-x", "");
    expect(agentChatSendTurn).not.toHaveBeenCalled();
  });
});
