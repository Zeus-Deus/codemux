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

// Native IPC seam only: keep the real pane subscription and task components.
vi.mock("@/lib/delegation", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/delegation")>(),
  delegationList: vi.fn().mockResolvedValue([]),
  onDelegationChanged: vi.fn().mockResolvedValue(() => {}),
}));

let currentMessages: unknown[] = [];
let useRealTranscript = false;
let useRealComposer = false;
// Overridable per-test: thread -> messages map so the new race-fix
// tests can observe which slice AgentChatPane subscribes to.
let currentThreadsMap: Record<string, unknown[]> = {};
// Per-thread slice field overrides (mode, permissionMode, etc.)
// used by the mode-pill removal tests to seed an "ask" or "plan"
// pill state before the X-button click.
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
  /** Composer text — the Thread Scope deferred-worktree submit tests
   *  seed this so the pane's `draft` (slice.inputDraft) is non-empty. */
  inputDraft?: string;
  /** Live-turn flag. The send-anchor persistence test flips this to prove
   *  a turn settling leaves the anchor untouched. */
  streaming?: boolean;
  /** Durable resume cursor. `undefined` (the default) means "never
   *  hydrated", which sends the mount effect down the cold path. */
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
// The recovery path calls these on the draft it finishes materialising.
const markDraftPromotedMock = vi.fn();
const clearDraftMock = vi.fn();
// Hoisted so the model-seed effect tests can observe whether (and
// with what) setModel was called from inside AgentChatPane's mount.
// Stable across selector calls — the agent-chat-store mock below
// reuses this exact spy in every state object it produces.
const setModelMock = vi.fn();
// Same hoisting pattern for the mode-pill removal tests so they can
// assert which slice setters were called with which values.
const setModeMock = vi.fn();
const setModePriorMock = vi.fn();
const setPermissionModeMock = vi.fn();
const setInputDraftMock = vi.fn();
const markRequestResolvedMock = vi.fn();
const setHasDebugActivityMock = vi.fn();
const setDebugActivityResolvedMock = vi.fn();
// Hoisted so the mount-seed effect tests (design F) can assert which
// picker fields the pane restored from the persisted session row.
const setEffortMock = vi.fn();
const setContextWindowMock = vi.fn();
const setServiceTierMock = vi.fn();
const setResumeCursorMock = vi.fn();
// Hoisted mock for the bug/chat-agent-empty regression test (an
// unmount/remount that lands on an existing thread should pull the
// persisted transcript and overlay it onto the in-memory slice when
// disk has more rendered messages than memory).
const hydrateThreadMock = vi.fn();
// Warm cursor resume: the tail merge and the cursor-invalidate escape
// hatch the mount effect uses when a read fails.
const applyPayloadsTailMock = vi.fn();
const invalidateThreadCursorMock = vi.fn();
// Mount registration keeps eviction off a displayed thread; the pane just
// has to call it and run the returned unregister on teardown.
const unregisterMountedThreadMock = vi.fn();
const registerMountedThreadMock = vi.fn(() => unregisterMountedThreadMock);
// Hoisted so the deferred-worktree submit tests can assert the
// optimistic user bubble was appended to the NEW worktree's thread.
const appendUserMessageMock = vi.fn();
/** Stable across `getState()` calls so a test can assert what the pane
 *  imperatively folded into the slice (e.g. Stop's local settle). */
const applyEventMock = vi.fn();

// Only virtual layout is replaced: provenance tests use real cached transcripts,
// message rows, markdown, and (where requested) the real Composer.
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
  }) => (
    <div
      data-testid="transcript"
      data-streaming={String(streaming ?? false)}
      data-message-count={messages.length}
      // The new-turn scroll contract's navigation intent. Empty string
      // encodes "no anchor" (nothing reserved / rolled back).
      data-send-anchor-nonce={sendAnchor ? String(sendAnchor.nonce) : ""}
      data-send-anchor-client-nonce={sendAnchor?.clientNonce ?? ""}
      data-thread-key={threadKey ?? ""}
      data-jump-card={subagentJumpRequest?.cardId}
      data-jump-child={subagentJumpRequest?.subagentId}
      // Empty string encodes "no marker timestamp" (plain divider); a
      // numeric string is the parsed session `created_at` the pane wired
      // through for the D2 marker.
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
      {/* Lets the viewMode-swap test trigger the pane's real
          onEnterSubagent handler without mounting the full card. */}
      <button
        data-testid="enter-subagent"
        onClick={(event) => onEnterSubagent?.("sub-1", event.ctrlKey || event.metaKey)}
      />
      {/* Dispatching a queued turn is a send, so it takes the same
          new-turn scroll contract as a composer submission. */}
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
    // The real Composer focuses on the rising edge of `focusOnMount` and
    // never hands focus back, so a request holds for the stub's lifetime.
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
      {/* The real composer docks the strip above its pill, so the mock
          has to render the slot for the pane's drill-in visibility rule to
          be observable. */}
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
      {/* Design G persist coverage: exercise the pane's real picker
          handlers so the test can assert the fire-and-forget
          `agentChatUpdateSessionConfig` write. */}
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
      {/* Permission-mode picker selection. Per-turn providers have to
          push the choice onto the LIVE session; per-session ones
          restart. Both branches are asserted below. */}
      <button
        data-testid="permission-mode-change"
        onClick={() => onPermissionModeChange("ask")}
      />
    </div>
    );
  };
  return { Composer: (props: React.ComponentProps<typeof RealComposer>) => useRealComposer ? <RealComposer {...props} /> : <StubComposer {...props} /> };
});

// Thread Scope row — the sole empty-state scope surface (below the
// composer). Stubbed because its three popovers own their own store
// subscriptions / Tauri round-trips; these tests exercise the PANE's
// dispatch wiring, and the row's own rendering lives in
// ThreadScopeRow.test.tsx.
type ThreadScopeRowStubProps = {
  location:
    | {
        kind: "workspace";
        isHome: boolean;
        onSelectHomeWorkspace: (workspaceId: string) => void;
        onSelectProject: (projectPath: string) => void;
      }
    | { kind: "draft" };
  projectPath: string | null;
  // A workspace-bound pane always passes a FIXED scope — its workspace
  // has one checkout that every pane in it shares, so there is no
  // per-thread worktree choice to make here.
  scope:
    | { kind: "fixed"; branch: string | null }
    | { kind: "editable"; checkoutMode: "current" | "worktree" };
  disabled?: boolean;
};
let lastThreadScopeRowProps: ThreadScopeRowStubProps | null = null;
vi.mock("./pickers/ThreadScopeRow", () => ({
  // Class-string constants consumed by the Context Row's strip shell.
  SCOPE_STRIP: "scope-strip-stub",
  SCOPE_STRIP_INSET: "scope-strip-inset-stub",
  ThreadScopeRow: (props: ThreadScopeRowStubProps) => {
    lastThreadScopeRowProps = props;
    return (
      <button
        data-testid="thread-scope-row-stub"
        data-location-kind={props.location.kind}
        data-is-home={
          props.location.kind === "workspace" && props.location.isHome
            ? "true"
            : "false"
        }
        data-project-path={props.projectPath ?? ""}
        data-scope-kind={props.scope.kind}
        data-base-branch={
          props.scope.kind === "fixed" ? props.scope.branch ?? "" : ""
        }
      />
    );
  },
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
  // Pure payload helper the pane applies to every live event.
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
  // Provider health is probed only on picker intent or start/send failure.
  // Keep any explicit failure-path probe pending so no banner state churns
  // mid-test; banner tests drive the store directly.
  agentChatProviderHealth: vi.fn(() => new Promise(() => {})),
  // Runtime intent on a pane also warms the provider catalog. Keep that
  // harvest pending too, so picker state never churns mid-test.
  listChatProviderCapabilities: vi.fn(() => new Promise(() => {})),
  // The pane's mount-seed effect (design F) fetches the persisted
  // session row to restore picker config + resume cursor. Default to
  // `null` (no persisted row) so tests that don't seed a record fall
  // back to the provider default; the seed tests override per-case.
  agentChatGetSession: vi.fn().mockResolvedValue(null),
  agentChatInterruptTurn: vi.fn().mockResolvedValue(undefined),
  // The pane's mount-time hydrate effect calls this whenever it lands
  // with a truthy threadId — return an empty transcript so the effect
  // short-circuits without exercising the resume path in unit tests.
  agentChatListMessages: vi.fn().mockResolvedValue([]),
  // Cursor resume reads. `after` returns rows (`{id, payload}`); the
  // head probe guards against a cursor from a foreign id space.
  agentChatListMessagesAfter: vi.fn().mockResolvedValue([]),
  // Existing pane scenarios supply complete, small histories through the
  // shared row-read stub. Paging/error behavior is exercised in cursor-hydrate.
  agentChatListMessagesTail: vi.fn(async (threadId: string) => {
    const { agentChatListMessagesAfter } = await import("@/tauri/commands");
    const rows = await agentChatListMessagesAfter(threadId, null);
    return { rows, total_rows: rows.length, complete: true };
  }),
  agentChatListMessagesBefore: vi.fn().mockResolvedValue([]),
  agentChatThreadHeadId: vi.fn().mockResolvedValue(null),
  // Liveness probe fired right after the transcript read on the
  // hydrate path. Default to `false` (no live turn) so hydrate keeps its
  // resume-path behavior unless a test opts into the live-run case.
  agentChatTurnActive: vi.fn().mockResolvedValue(false),
  agentChatListQueuedTurns: vi.fn().mockResolvedValue([]),
  agentChatCancelSavedQueuedTurn: vi.fn().mockResolvedValue(true),
  agentChatEditQueuedTurn: vi.fn().mockResolvedValue(true),
  agentChatMoveQueuedTurn: vi.fn().mockResolvedValue(true),
  agentChatSendSavedQueuedTurn: vi.fn().mockResolvedValue({ turn_id: "", queued_id: null }),
  // The D2 session-start marker effect looks the active thread up in the
  // persisted sessions list; default to empty so it clears to the plain
  // divider unless a test seeds a record.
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
  // Picker handlers (design G) mirror every change into this DB-only
  // persist command, fire-and-forget. Default no-op.
  agentChatUpdateSessionConfig: vi.fn().mockResolvedValue(undefined),
  grepCountPattern: vi.fn().mockResolvedValue(0),
  // Thread Scope deferred-worktree path — AgentChatPane imports
  // `createDeferredWorktree` from materialize.ts, which pulls these
  // command bindings in transitively. Defaults match the shape the
  // deferred-submit tests assert on; per-test overrides as needed.
  applyPreset: vi.fn().mockResolvedValue(undefined),
  createEmptyWorkspace: vi.fn().mockResolvedValue("ws-empty"),
  // `createDeferredWorktree` calls the *Result variant. `cwd: null` keeps
  // the worktree cwd resolving through the store (`waitForWorkspaceCwd`),
  // matching the pre-fix path these tests assert on.
  createWorktreeWorkspaceResult: vi
    .fn()
    .mockResolvedValue({ workspaceId: "ws-new", cwd: null, adopted: false }),
  generateBranchName: vi.fn().mockResolvedValue("ai-named-branch"),
  generateRandomBranchName: vi.fn().mockResolvedValue("random-branch"),
  generateWorkspaceTitle: vi.fn().mockResolvedValue("AI Workspace Title"),
  getHomeDir: vi.fn().mockResolvedValue("/home/user"),
  renameWorkspace: vi.fn().mockResolvedValue(undefined),
  // MCP warmup fired on the empty-state mount; no-op in tests.
  primeChatMcp: vi.fn().mockResolvedValue(undefined),
  hostsList: vi.fn().mockResolvedValue([]),
  listMcpServers: vi.fn().mockResolvedValue([]),
  startSkillsWatcher: vi.fn().mockResolvedValue(undefined),
  listChatSlashCommands: vi.fn().mockResolvedValue([]),
  // Host-scoped source-control preflight behind the composer's hosting
  // attach rows. Default to a fully usable checkout; the gating tests
  // override per-case.
  checkProviderAuth: vi.fn().mockResolvedValue({
    kind: "github",
    supported: true,
    installed: true,
    authenticated: true,
    username: "test",
  }),
  // Image staging (imported by the image-staging helper); only invoked
  // when a test stages an image, which these don't.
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
        // Home detection after the Stage B rework is path-based:
        // `project_root === homeDir`. `workspace_type` is irrelevant.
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
  // Pure helper used inside the Home-target ProjectPicker onChange to
  // resolve the workspace to activate. Mirrors the real
  // groupWorkspacesByProject's signature.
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
    // Merge the legacy `thread-x` (used by existing tests) with any
    // per-test `currentThreadsMap` entries so new tests can seed a
    // specific thread id like `draft-thread-42`. Per-thread slice
    // overrides come from `currentSliceOverrides` so a test can seed
    // mode / modePriorPermissionMode without touching the messages map.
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
  const mockStore = Object.assign(
    vi.fn((selector: (state: unknown) => unknown) => {
      const state = {
        threads: buildThreads(),
        ensureThread: vi.fn(),
        setInputDraft: setInputDraftMock,
        setModel: setModelMock,
        setPermissionMode: setPermissionModeMock,
        setSessionLaunchMode: vi.fn(),
        setEffort: setEffortMock,
        setContextWindow: setContextWindowMock,
        setServiceTier: setServiceTierMock,
        setResumeCursor: setResumeCursorMock,
        setMode: setModeMock,
        setModePriorPermissionMode: setModePriorMock,
        setHasDebugActivity: setHasDebugActivityMock,
        setDebugActivityResolved: setDebugActivityResolvedMock,
        migrateThreadId: vi.fn(),
        appendUserMessage: vi.fn(),
        removeUserMessageByNonce: vi.fn(),
        addStagedAttachment: vi.fn(),
        updateStagedAttachment: vi.fn(),
        removeStagedAttachment: vi.fn(),
        clearStagedAttachments: vi.fn(),
        markRequestResponding: vi.fn(),
        markRequestResolved: markRequestResolvedMock,
        applyEvent: vi.fn(),
      };
      return selector(state);
    }),
    {
      getState: () => ({
        threads: buildThreads(),
        applyEvent: applyEventMock,
        applyLiveEvents: vi.fn(),
        // Session bring-up seeds the agent-chat slice through these
        // after start_session resolves.
        ensureThread: vi.fn(),
        setPermissionMode: vi.fn(),
        setSessionLaunchMode: vi.fn(),
        setModel: setModelMock,
        setEffort: setEffortMock,
        setContextWindow: setContextWindowMock,
        setServiceTier: setServiceTierMock,
        setMode: setModeMock,
        // Thread Scope deferred-worktree submit seeds the NEW thread's
        // optimistic user bubble through getState().
        appendUserMessage: appendUserMessageMock,
        // Exposed on getState so the mount-time hydrate effect can
        // imperatively replace the slice (cold) or fold in a cursor
        // tail (warm).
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
    // The pane registers its thread so warm-slice eviction can't drop a
    // transcript that is on screen. Returns the unregister.
    registerMountedThread: () => registerMountedThreadMock(),
  };
});

import { AgentChatPane } from "./AgentChatPane";
import { useAgentChatEvents } from "@/hooks/use-agent-chat-events";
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

// Most component tests exercise behavior after a chat pane has been chosen.
// Keep that explicit while individual startup tests can reset the gate.
beforeEach(() => {
  vi.mocked(agentChatGetSession).mockReset().mockResolvedValue(null);
  useProviderRuntimeIntent.getState().reset();
  useProviderRuntimeIntent.getState().observe("claude");
});

afterEach(cleanup);
afterEach(() => {
  // Vitest globals are off, so Testing Library never auto-unmounts. Without
  // this every test left its pane mounted — live subscriptions, listeners
  // and all — and the file's heap climbed ~40MB per test until the worker
  // ran out of memory in CI.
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

function interactWithCachedTranscript(container: HTMLElement) {
  const target = container.querySelector('[data-transcript-cache-host] > div')!;
  expect(target).not.toBeNull();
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
    // It is a composer-strip row now, not a card floating above the input.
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
    await waitFor(() => expect(view.container.querySelector('[data-message-id="user"]')).not.toBeNull());
    assertPassive();
    expect(view.queryByTestId("composer")).toBeNull();
    interactWithCachedTranscript(view.container);
    expect(observeIntent).not.toHaveBeenCalled();
    await act(async () => metadata({ imported_from: "claude:fixture" } as AgentChatSessionRecord));
    assertPassive();
    interactWithCachedTranscript(view.container);
    expect(observeIntent).not.toHaveBeenCalled();
    observeIntent.mockRestore();
    expect(agentChatStartSession).not.toHaveBeenCalled();
    expect(agentChatSendTurn).not.toHaveBeenCalled();
  });
  it("keeps the normal live cached transcript intent capture", async () => {
    const view = render(cachedPane());
    await waitFor(() => expect(view.getByTestId("composer")).toBeInTheDocument());
    interactWithCachedTranscript(view.container);
    expect(useProviderRuntimeIntent.getState().providers.claude).toBe(true);
  });
  it("never launches an unbound pane from pending, failed or imported cache interactions", async () => {
    let reject!: (error: Error) => void;
    vi.mocked(agentChatGetSession).mockImplementationOnce(() => new Promise((_resolve, r) => { reject = r; }));
    const view = render(cachedPane("thread-x", true));
    interactWithCachedTranscript(view.container);
    expect(useProviderRuntimeIntent.getState().providers.claude).not.toBe(true);
    await act(async () => reject(new Error("metadata offline")));
    interactWithCachedTranscript(view.container);
    expect(useProviderRuntimeIntent.getState().providers.claude).not.toBe(true);
    vi.mocked(agentChatGetSession).mockResolvedValueOnce({ imported_from: "claude:fixture" } as AgentChatSessionRecord);
    fireEvent.click(view.getByRole("button", { name: "Retry conversation check" }));
    await waitFor(() => expect(view.getByTestId("composer")).toBeInTheDocument());
    interactWithCachedTranscript(view.container);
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
    interactWithCachedTranscript(view.container);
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
    // Nothing is starting yet: the composer is told so, and must not read
    // as a progress state (the real Composer keys its placeholder on this).
    expect(composer.getAttribute("data-session-ready")).toBe("false");
    expect(composer.getAttribute("data-session-awaiting-intent")).toBe("true");

    // Once intent is observed the start is in flight, and "Starting
    // session…" becomes honest again.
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

    // What `launchAgentChatPane` records before the pane is created.
    useProviderRuntimeIntent.getState().observe("claude");
    render(<AgentChatPane pane={paneWithoutThread} />);
    await act(async () => {});
    await waitFor(() => expect(agentChatStartSession).toHaveBeenCalledTimes(1));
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

  it("renders ChatHomeLanding when messages.length === 0", async () => {
    currentMessages = [];
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    expect(
      container.querySelector('[data-testid="home-landing"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="transcript"]'),
    ).toBeNull();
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

    // The read comes back empty: this really is a new chat.
    await act(async () => {
      finishRead([]);
    });
    await waitFor(() =>
      expect(container.querySelector('[data-testid="home-landing"]')).not.toBeNull(),
    );
    expect(container.querySelector('[data-testid="transcript-skeleton"]')).toBeNull();
  });

  it("renders ChatTranscript + Composer when messages.length >= 1", async () => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    expect(
      container.querySelector('[data-testid="transcript"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="composer"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="home-landing"]'),
    ).toBeNull();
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

// ── Source-control preflight → composer gating ──
//
// The pane owns the probe; the composer only renders what it is handed.
// A CLI that is not installed used to arrive as `null` ("the auth
// question doesn't apply"), which the composer's gate read as "nothing
// known to be wrong" and left the hosting attach rows live onto a
// picker that could only error. It has to arrive as a plain `false`,
// with the missing-CLI nuance carried by its own flag.
describe("AgentChatPane source-control preflight", () => {
  beforeEach(() => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentThreadsMap = {};
    currentDraftsById = {};
    workspaceIdForPaneOverride = "ws-home";
    _resetProviderAuthCache();
  });

  it("reports a missing provider CLI as not authenticated", async () => {
    vi.mocked(checkProviderAuth).mockResolvedValueOnce({
      kind: "github",
      supported: true,
      installed: false,
      authenticated: false,
      operations: NO_OPERATIONS,
      username: null,
    });
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await waitFor(() => {
      const composer = container.querySelector('[data-testid="composer"]');
      expect(composer?.getAttribute("data-provider-cli-installed")).toBe(
        "false",
      );
      expect(composer?.getAttribute("data-provider-authenticated")).toBe(
        "false",
      );
    });
  });

  it("passes a usable CLI through as authenticated", async () => {
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await waitFor(() => {
      const composer = container.querySelector('[data-testid="composer"]');
      expect(composer?.getAttribute("data-provider-cli-installed")).toBe(
        "true",
      );
      expect(composer?.getAttribute("data-provider-authenticated")).toBe(
        "true",
      );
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
    // Seed a non-empty composer draft so the test also proves the Continue
    // send does not depend on the draft (it sends the literal 'Continue').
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
    // No images travel with a Continue send even if attachments were staged.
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
    // The Continue chip stands down while the usage row is up.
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
    // The checkpoint list loads after mount; until then there is nothing to
    // revert to.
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

    // One identity for the optimistic bubble, the anchor, and the turn the
    // backend was asked to run — so the transcript anchors the row the user
    // actually just sent rather than whatever happens to be last.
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

  it("issues a fresh nonce per send so two identical prompts are two intents", async () => {
    const { agentChatSendTurn } = await import("@/tauri/commands");
    // The first send fails, which both clears the anchor and releases the
    // in-flight guard; the retry must read as a *new* navigation intent even
    // though the prompt text is byte-identical.
    vi.mocked(agentChatSendTurn)
      .mockRejectedValueOnce(new Error("boom") as never)
      .mockResolvedValue({ turn_id: "turn-1", queued_id: null } as never);

    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(container.querySelector('[data-testid="composer-submit"]')!);
    await waitFor(() => expect(anchorNonce(container)).toBe(""));

    fireEvent.click(container.querySelector('[data-testid="composer-submit"]')!);
    await waitFor(() => expect(anchorNonce(container)).toBe("2"));
  });

  it("keeps text typed while a failed send was in flight", async () => {
    const { agentChatSendTurn } = await import("@/tauri/commands");
    vi.mocked(agentChatSendTurn).mockImplementationOnce(async () => {
      // The composer stays editable while the send is in flight.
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
    // The bubble already exists (appended optimistically when it queued),
    // so its own nonce is the identity to anchor on.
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
    // There is no rollback path for a queued bubble — it just stays queued —
    // so the anchor has to be released explicitly or the list sits reserving
    // space for a turn that will never stream.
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

  it("leaves restoring a cancelled queued message to its cancellation event", async () => {
    // The store restores the text when `queued_turn_cancelled` arrives, so a
    // cancel racing a session failure cannot lose it or restore it twice.
    currentSliceOverrides = {
      "thread-x": { inputDraft: "draft already in progress" },
    };
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(container.querySelector('[data-testid="cancel-queued"]')!);

    const { agentChatCancelQueuedTurn } = await import("@/tauri/commands");
    await waitFor(() => {
      expect(vi.mocked(agentChatCancelQueuedTurn)).toHaveBeenCalledWith(
        expect.anything(),
        "thread-x",
        "q-1",
      );
    });
    expect(setInputDraftMock).not.toHaveBeenCalled();
  });

  it("does not resurrect an already-dispatched queued message in the composer", async () => {
    const { agentChatCancelQueuedTurn } = await import("@/tauri/commands");
    vi.mocked(agentChatCancelQueuedTurn).mockResolvedValueOnce(false);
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
    // The anchor outlives the turn: the reserved space collapsing at settle
    // is exactly the viewport yank the contract exists to prevent, so the
    // parked prompt (and the space under it) must not move when the run
    // finishes. The anchor is replaced by the next send and dropped on
    // rollback or thread switch instead.
    currentSliceOverrides = {
      "thread-x": { inputDraft: "hello there", streaming: true },
    };
    const { container, rerender } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(container.querySelector('[data-testid="composer-submit"]')!);
    await waitFor(() => expect(anchorNonce(container)).toBe("1"));

    // The run finishes — nothing about the anchor changes.
    currentSliceOverrides = {
      "thread-x": { inputDraft: "hello there", streaming: false },
    };
    rerender(<AgentChatPane pane={pane} />);
    await waitFor(() =>
      expect(container.querySelector('[data-testid="transcript"]')).not.toBeNull(),
    );
    expect(anchorNonce(container)).toBe("1");
  });

  it("clears the anchor when the send fails, so no reserved space is stranded", async () => {
    const { agentChatSendTurn } = await import("@/tauri/commands");
    vi.mocked(agentChatSendTurn).mockRejectedValue(new Error("boom") as never);

    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(container.querySelector('[data-testid="composer-submit"]')!);
    await waitFor(() => {
      expect(vi.mocked(agentChatSendTurn)).toHaveBeenCalledTimes(1);
    });
    // The optimistic bubble was rolled back; its reserved response space
    // has to go with it.
    await waitFor(() => expect(anchorClientNonce(container)).toBe(""));
    expect(anchorNonce(container)).toBe("");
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

    // Orchestrator mode: the (mocked) transcript is shown, no breadcrumb.
    expect(container.querySelector('[data-testid="transcript"]')).not.toBeNull();

    // Enter the subagent via the real onEnterSubagent handler.
    fireEvent.click(container.querySelector('[data-testid="enter-subagent"]')!, { ctrlKey: true });

    // Drill-in mode: transcript gone, breadcrumb + read-only banner shown.
    expect(container.querySelector('[data-testid="transcript"]')).toBeNull();
    expect(container.textContent).toContain("Open parent");
    expect(container.textContent).toContain("Read-only. Message the parent");
    // The drill-in shows the subagent name in both the banner and breadcrumb.
    expect(container.textContent).toContain("Explore");

    // Esc returns to the orchestrator transcript.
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
    // Orchestrator mode: one live subagent — the strip is up, handed to
    // the composer through its strip slot.
    const runningRow =
      '[data-testid="composer-strip-row"][data-kind="running"]';
    expect(
      container.querySelector(`[data-testid="composer-top-strip"] ${runningRow}`),
    ).not.toBeNull();

    fireEvent.click(container.querySelector('[data-testid="enter-subagent"]')!, { ctrlKey: true });
    // Design: the strip only shows in the conversation view.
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
  // Regression base: the user submits a turn, switches workspaces (the
  // inactive workspace's pane tree unmounts entirely per
  // workspace-main.tsx), the live event broadcaster drops events with no
  // listener attached, and the user comes back to a chat that shows only
  // the optimistic user message — even though the agent ran and the
  // backend persisted the full transcript to SQLite.
  //
  // Phase 3 resumes that transcript BY CURSOR: a warm slice asks for the
  // rows after its `lastPersistedEventId`, a cold one reads the thread
  // from the start. The old rendered-message-count guard is gone — it
  // was not a durable position and was wrong in both directions.
  const userPayload = JSON.stringify({
    type: "user_message",
    thread_id: "thread-x",
    text: "hello",
  });
  // Persisted assistant reply, shaped per the reducer's
  // `item_completed` / `assistant_text` arms.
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
    vi.mocked(agentChatThreadHeadId).mockReset();
    vi.mocked(agentChatThreadHeadId).mockResolvedValue(null);
    vi.mocked(agentChatTurnActive).mockReset();
    vi.mocked(agentChatTurnActive).mockResolvedValue(false);
    hydrateThreadMock.mockClear();
    applyPayloadsTailMock.mockClear();
    invalidateThreadCursorMock.mockClear();
  });

  it("reads from the start of the thread when the slice has no cursor", async () => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await waitFor(() => {
      expect(vi.mocked(agentChatListMessagesAfter)).toHaveBeenCalledWith(
        "thread-x",
        null,
      );
    });
    // No cursor means no head probe — there is nothing to validate.
    expect(vi.mocked(agentChatThreadHeadId)).not.toHaveBeenCalled();
  });

  it("hydrates the slice from a cold read", async () => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    vi.mocked(agentChatListMessagesAfter).mockResolvedValue(rows);
    render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await waitFor(() => {
      expect(hydrateThreadMock).toHaveBeenCalledWith("thread-x", rows, {
        runLive: false,
        provider: "claude",
      });
    });
    // Every completed cold pass uses the direct replay path. Component
    // lifecycle remounts (notably React StrictMode on slower CI runners)
    // may start another pass, so exact invocation count belongs to the
    // cursor-hydrate unit suite rather than this wiring test.
    expect(hydrateThreadMock).toHaveBeenCalled();
    for (const call of hydrateThreadMock.mock.calls) {
      expect(call).toEqual([
        "thread-x",
        rows,
        { runLive: false, provider: "claude" },
      ]);
    }
    expect(applyPayloadsTailMock).not.toHaveBeenCalled();
  });

  it("hydrates with runLive:true when the backend reports the turn is still active", async () => {
    // The workspace-switch false-positive: a healthy live run whose pane
    // remounted. The persisted tail has no terminal event after the last
    // user turn, but the backend confirms the turn is in flight, so
    // hydrate must pass runLive so the streaming marker shows instead of
    // the Run-interrupted divider.
    currentMessages = [{ kind: "user_message", id: "m1" }];
    vi.mocked(agentChatListMessagesAfter).mockResolvedValue(rows);
    vi.mocked(agentChatTurnActive).mockResolvedValue(true);
    render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await waitFor(() => {
      expect(hydrateThreadMock).toHaveBeenCalledWith("thread-x", rows, {
        runLive: true,
        provider: "claude",
      });
    });
  });

  it("falls back to interrupted (runLive:false) when the liveness probe rejects", async () => {
    // A backend without the command, or a transient failure, must degrade
    // to today's heuristic behavior rather than blocking hydrate.
    currentMessages = [{ kind: "user_message", id: "m1" }];
    vi.mocked(agentChatListMessagesAfter).mockResolvedValue(rows);
    vi.mocked(agentChatTurnActive).mockRejectedValue(
      new Error("command unavailable"),
    );
    render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await waitFor(() => {
      expect(hydrateThreadMock).toHaveBeenCalledWith("thread-x", rows, {
        runLive: false,
        provider: "claude",
      });
    });
  });

  it("asks only for the tail when the slice carries a cursor", async () => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentSliceOverrides = { "thread-x": { lastPersistedEventId: 10 } };
    vi.mocked(agentChatThreadHeadId).mockResolvedValue(12);
    vi.mocked(agentChatListMessagesAfter).mockResolvedValue(rows);
    render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await waitFor(() => {
      expect(applyPayloadsTailMock).toHaveBeenCalledWith("thread-x", rows, {
        runLive: false,
        provider: "claude",
      });
    });
    expect(vi.mocked(agentChatListMessagesAfter)).toHaveBeenCalledWith(
      "thread-x",
      10,
    );
    // The transcript prefix is never rebuilt on the warm path.
    expect(hydrateThreadMock).not.toHaveBeenCalled();
  });

  it("does no work at all when a warm thread has not moved", async () => {
    // The exit gate: revisiting an unchanged warm thread costs one empty
    // tail read and zero reductions.
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentSliceOverrides = { "thread-x": { lastPersistedEventId: 12 } };
    vi.mocked(agentChatThreadHeadId).mockResolvedValue(12);
    vi.mocked(agentChatListMessagesAfter).mockResolvedValue([]);
    render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await waitFor(() => {
      expect(vi.mocked(agentChatListMessagesAfter)).toHaveBeenCalledWith(
        "thread-x",
        12,
      );
    });
    expect(applyPayloadsTailMock).not.toHaveBeenCalled();
    expect(hydrateThreadMock).not.toHaveBeenCalled();
    // Not even the liveness probe — there is nothing to interpret.
    expect(vi.mocked(agentChatTurnActive)).not.toHaveBeenCalled();
  });

  it("cold-hydrates when the cursor sits above the thread's head", async () => {
    // A cursor inherited from a merged / deleted thread: its rows were
    // re-homed under another thread_id keeping their original ids, so the
    // tail read would look empty forever.
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentSliceOverrides = { "thread-x": { lastPersistedEventId: 900 } };
    vi.mocked(agentChatThreadHeadId).mockResolvedValue(12);
    vi.mocked(agentChatListMessagesAfter).mockImplementation(
      async (_thread: string, afterId: number | null) =>
        afterId === null ? rows : [],
    );
    render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await waitFor(() => {
      expect(hydrateThreadMock).toHaveBeenCalledWith("thread-x", rows, {
        runLive: false,
        provider: "claude",
      });
    });
    expect(applyPayloadsTailMock).not.toHaveBeenCalled();
  });

  it("swallows read failures and forgets the cursor so the next visit rebuilds", async () => {
    currentMessages = [{ kind: "user_message", id: "m1" }];
    currentSliceOverrides = { "thread-x": { lastPersistedEventId: 10 } };
    vi.mocked(agentChatListMessagesAfter).mockRejectedValue(
      new Error("simulated SQLite read failure"),
    );
    expect(() => render(<AgentChatPane pane={pane} />)).not.toThrow();
    await waitFor(() => {
      expect(invalidateThreadCursorMock).toHaveBeenCalledWith("thread-x");
    });
    expect(hydrateThreadMock).not.toHaveBeenCalled();
    expect(applyPayloadsTailMock).not.toHaveBeenCalled();
  });
});

describe("AgentChatPane session-start marker wiring (D2)", () => {
  // The pane resolves the active thread's `created_at` from the persisted
  // sessions list and hands it to ChatTranscript as `sessionStartedAt`;
  // the transcript stub echoes it into `data-session-started-at`.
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
    // Reset the mount-time hydrate mock a sibling block left rejecting,
    // so its caught-and-logged failure doesn't spam this block's stderr.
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

  it("falls back to the plain divider (no timestamp) when no record matches the thread", async () => {
    vi.mocked(agentChatListSessions).mockResolvedValue([
      makeSessionRecord({
        thread_id: "some-other-thread",
        created_at: "2026-07-03T14:52:00Z",
      }),
    ]);
    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await waitFor(() => {
      expect(vi.mocked(agentChatListSessions)).toHaveBeenCalled();
    });
    // No await-able change to observe, so assert the steady state: the
    // stub kept its empty marker attribute.
    const transcript = container.querySelector('[data-testid="transcript"]');
    expect(transcript?.getAttribute("data-session-started-at")).toBe("");
  });

  it("ignores an unparseable created_at and renders the plain divider", async () => {
    vi.mocked(agentChatListSessions).mockResolvedValue([
      makeSessionRecord({ thread_id: "thread-x", created_at: "not-a-date" }),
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

    // Transcript renders the seeded slice (one message), not the
    // empty default.
    const transcript = container.querySelector(
      '[data-testid="transcript"]',
    ) as HTMLElement | null;
    expect(transcript).not.toBeNull();
    expect(transcript!.getAttribute("data-message-count")).toBe("1");
    // Critical: no duplicate session started.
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
    // The focus signal is deliberately consumed after mount. Later native
    // invalidations may paint false; test the actual focus, not that old prop.
    await waitFor(() => expect(container.querySelector("textarea")).toHaveFocus());
    await act(async () => {});
    expect(container.querySelector("textarea")).toHaveFocus();
  });

  it("starts a fresh session when pane.thread_id is null AND no promoted draft claims this workspace", async () => {
    // No drafts → the pane is a true blank slate, so the existing
    // mint-and-start branch should still fire.
    currentDraftsById = {};
    render(<AgentChatPane pane={paneNoThread} />);
    await act(async () => {});
    expect(agentChatStartSession).toHaveBeenCalledTimes(1);
  });

  it("does not start a fresh session when pane.thread_id is already populated", async () => {
    const paneWithThread = { ...paneNoThread, thread_id: "thread-x" };
    render(<AgentChatPane pane={paneWithThread} />);
    await act(async () => {});
    expect(agentChatStartSession).not.toHaveBeenCalled();
  });

  it("recovers a materialised draft whose session start failed even though the pane is already bound to its thread", async () => {
    // Panes are born bound to the draft's thread now, so a materialise
    // that got its pane but lost `start_session` leaves a BOUND pane with
    // no session behind it. The bound branch used to return immediately,
    // which made this draft unrecoverable — the unbound recovery branch it
    // was written for can never be reached. The claim accepts a start
    // whose expected thread is the pane's current binding, so recovery is
    // the same call with that id named.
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
      // The pane's own binding, so the backend's claim lets it through.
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
    // Every client shares one backend and one app-state snapshot, so two
    // of them can mount the same freshly created pane while it is still
    // unbound and both reach the mint-and-start branch. The backend
    // claims the pane BEFORE spawning, so the loser's provider never
    // ran: there is nothing to report and nothing to retry. The winning
    // binding rides along in the rejection — follow it.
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
    // The pane now renders the winner's thread, not an empty slice.
    await waitFor(() => {
      const transcript = container.querySelector(
        '[data-testid="transcript"]',
      ) as HTMLElement | null;
      expect(transcript).not.toBeNull();
      expect(transcript!.getAttribute("data-message-count")).toBe("1");
    });
    expect(agentChatStartSession).toHaveBeenCalledTimes(1);
    // A race the user didn't cause and can't act on must stay silent.
    expect(errorToast).not.toHaveBeenCalled();
    errorToast.mockRestore();
  });

  it("syncs local threadId state when pane.thread_id transitions from null to set after mount", async () => {
    // Mount with thread_id null and no promoted draft → fresh session
    // branch fires.
    currentDraftsById = {};
    const { rerender, container } = render(
      <AgentChatPane pane={paneNoThread} />,
    );
    await act(async () => {});
    expect(agentChatStartSession).toHaveBeenCalledTimes(1);

    // Rerender with thread_id populated (simulating the delayed
    // state-emit from Rust landing after mount). The prop-sync effect
    // should update local state; the existing mint-branch's
    // `startAttempted` ref prevents a second call.
    currentThreadsMap = {
      "thread-late-arrival": [{ kind: "user_message", id: "m1" }],
    };
    rerender(
      <AgentChatPane pane={{ ...paneNoThread, thread_id: "thread-late-arrival" }} />,
    );
    // No additional session start.
    expect(agentChatStartSession).toHaveBeenCalledTimes(1);
    // Transcript now reflects the new slice's messages.
    const transcript = container.querySelector(
      '[data-testid="transcript"]',
    ) as HTMLElement | null;
    expect(transcript).not.toBeNull();
    expect(transcript!.getAttribute("data-message-count")).toBe("1");
  });
});

describe("AgentChatPane Thread Scope — the pane's scope is fixed, not chosen", () => {
  // A chat pane is bound to a REAL workspace, and that workspace owns
  // exactly one project root and one checkout, shared by every tab and
  // pane inside it. Nothing about a thread's scope is choosable here, so
  // the strip below the composer is the read-only Context Row from the
  // first render — the interactive `ThreadScopeRow` belongs to
  // `DraftChatSurface` alone.
  //
  // Both retired controls were app-wide relocations wearing per-thread
  // clothing: "New worktree" created a SECOND workspace off the parent
  // repo mid-send and moved the user into it (re-asking on every extra
  // chat tab, including tabs of an already worktree-backed workspace),
  // and the location picker activated another project's workspace,
  // abandoning whatever had been typed in this one.

  /** The below-composer strip, or null when none renders. */
  function strip(container: HTMLElement) {
    return container.querySelector('[data-testid="below-composer"] .scope-strip-stub');
  }

  beforeEach(() => {
    currentMessages = [];
    currentThreadsMap = {};
    currentSliceOverrides = {};
    currentDraftsById = {};
    workspaceIdForPaneOverride = "ws-home";
    setShowNewWorkspaceDialogMock.mockClear();
    setActiveDraftMock.mockClear();
    lastThreadScopeRowProps = null;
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
    expect(lastThreadScopeRowProps).toBeNull();
    const scoped = within(container);
    expect(scoped.getByText("foo")).toBeInTheDocument();
    expect(scoped.getByText("feat/login")).toBeInTheDocument();
    // Zone 1 stays empty — scope lives below the composer.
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
    // `project_root` is the PARENT repo, `cwd` the linked worktree —
    // the exact shape that used to re-offer "New worktree" per tab.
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
    // A pane sending into its own checkout creates no workspace, so
    // nothing else would ever title it and it kept the backend default.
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
    // The send lands first — naming is fire-and-forget behind it, so a
    // slow utility-model call can never delay the turn.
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
    // `messages.length === 0` (the gate that selects the naming handler)
    // only flips once the optimistic bubble lands, so both presses see an
    // empty thread. Only the send-in-flight ref rules the second one out,
    // and it has to do so BEFORE the namer runs — two utility-model
    // calls would otherwise race two different titles into the workspace,
    // the second landing before the first reached the store.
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
    // The guard is re-read AFTER the namer resolves, so drain the
    // fire-and-forget chain before asserting it declined to rename.
    await act(async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(vi.mocked(renameWorkspace)).not.toHaveBeenCalled();
  });

  it("does not name a home-rooted pane from its first message", async () => {
    // Home workspaces are not project checkouts; their titles stay
    // message-derived on the Home creation path.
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

  it("labels the strip from project_root, not cwd, when they differ", async () => {
    const featPane = seedProjectWorkspace({ cwd: "/projects/foo-feat-x" });
    const { container } = render(<AgentChatPane pane={featPane} />);
    await act(async () => {});
    expect(strip(container)!.querySelector("span[title]")!.getAttribute("title")).toBe(
      "/projects/foo",
    );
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

// ── Default-model seed effect ─────────────────────────────────────────
//
// Regression coverage for the bug where the ReasoningPicker disappeared
// after app restart / resume / any other path that left the slice with
// `model: null` under a pre-existing thread_id. The mount effect at the
// top of AgentChatPane short-circuits when threadId is set, so without
// a separate seed effect the slice's model would stay null and
// ReasoningPicker (`if (!model) return null`) would render nothing.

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
    // Without an explicit unmount the prior test's pane stays in the
    // DOM and its async session-start `.then(...)` callback fires its
    // setStoreModel call into the next test's accumulated mock.calls
    // — exactly the pollution that hid this bug initially. cleanup()
    // unmounts every render() from this test file.
    cleanup();
  });

  it("falls back to the provider default when no persisted row exists", async () => {
    // Pane already has a thread_id (existing pane reopened, or app
    // restart hydrated the pane snapshot but the in-memory store is
    // empty). Slice exists with model: null. The mount effect that
    // starts a session short-circuits in this branch, so the seed
    // effect must compensate. `agentChatGetSession` resolves null →
    // provider default.
    const existingPane = { ...pane, thread_id: "thread-x" };
    render(<AgentChatPane pane={existingPane} />);
    await act(async () => {});
    await waitFor(() => expect(setModelMock).toHaveBeenCalled());
    expect(agentChatGetSession).toHaveBeenCalledWith("thread-x");
    const [threadId, model] = setModelMock.mock.calls[0];
    expect(threadId).toBe("thread-x");
    // defaultModelForProvider("claude") falls back to the CLI's
    // "default" alias when capabilities aren't in the test environment.
    expect(model).toBe("default");
  });

  it("seeds the persisted model over the Opus default", async () => {
    // Bug #2: after restart the picker must show the user's chosen
    // model, not the Opus default. The persisted row wins.
    vi.mocked(agentChatGetSession).mockResolvedValue(
      makeRecord({ model: "claude-sonnet-4-6" }),
    );
    const existingPane = { ...pane, thread_id: "thread-x" };
    render(<AgentChatPane pane={existingPane} />);
    await act(async () => {});
    await waitFor(() => expect(setModelMock).toHaveBeenCalled());
    const [, model] = setModelMock.mock.calls[0];
    expect(model).toBe("claude-sonnet-4-6");
  });

  it("seeds effort / contextWindow / permissionMode from the record", async () => {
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
    // Finding 2: the post-fetch re-check must guard EACH field, not just
    // `model`. Here the slice's model is still null (so the effect
    // proceeds and seeds the model), but the user changed permission mode
    // to "acceptEdits" while `agent_chat_get_session` was in flight. The
    // stale persisted "plan" must NOT be written back over it.
    currentSliceOverrides = { "thread-x": { permissionMode: "acceptEdits" } };
    vi.mocked(agentChatGetSession).mockResolvedValue(
      makeRecord({ model: "claude-sonnet-4-6", permission_mode: "plan" }),
    );
    const existingPane = { ...pane, thread_id: "thread-x" };
    render(<AgentChatPane pane={existingPane} />);
    await act(async () => {});
    // The model still seeds (the user didn't touch it).
    await waitFor(() =>
      expect(setModelMock).toHaveBeenCalledWith(
        "thread-x",
        "claude-sonnet-4-6",
      ),
    );
    // ...but the user's in-flight permission-mode pick is preserved.
    expect(setPermissionModeMock).not.toHaveBeenCalledWith("thread-x", "plan");
  });

  it("restores resumeCursor from the persisted sdk_session_id", async () => {
    // Bug #1 support: a picker-triggered silent restart must resume the
    // durable SDK session rather than start fresh, so the mount seed
    // rebuilds { resume: sdk_session_id } into the slice.
    vi.mocked(agentChatGetSession).mockResolvedValue(
      makeRecord({ model: "claude-sonnet-4-6", sdk_session_id: "sdk-abc" }),
    );
    const existingPane = { ...pane, thread_id: "thread-x" };
    render(<AgentChatPane pane={existingPane} />);
    await act(async () => {});
    await waitFor(() => expect(setResumeCursorMock).toHaveBeenCalled());
    expect(setResumeCursorMock).toHaveBeenCalledWith("thread-x", {
      resume: "sdk-abc",
    });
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

  it("seeds resumeCursor null when the row has no sdk_session_id", async () => {
    vi.mocked(agentChatGetSession).mockResolvedValue(
      makeRecord({ model: "claude-sonnet-4-6", sdk_session_id: null }),
    );
    const existingPane = { ...pane, thread_id: "thread-x" };
    render(<AgentChatPane pane={existingPane} />);
    await act(async () => {});
    await waitFor(() => expect(setResumeCursorMock).toHaveBeenCalled());
    expect(setResumeCursorMock).toHaveBeenCalledWith("thread-x", null);
  });

  it("does not fetch the session row when there is no thread_id yet", async () => {
    // The "new pane" mount path takes a different branch — it starts
    // a session and the .then() handler seeds the model. The seed
    // effect must not fire its fetch pre-thread, otherwise we'd read
    // (and later write) the wrong key. Assert synchronously: the seed
    // effect calls `agentChatGetSession` before its first await, so a
    // guard failure surfaces without yielding — and yielding here would
    // race the null-thread start path, which legitimately seeds a model
    // once its own session resolves.
    const draftlessPane = {
      ...pane,
      thread_id: null as unknown as string,
    };
    render(<AgentChatPane pane={draftlessPane} />);
    expect(agentChatGetSession).not.toHaveBeenCalled();
  });

  it("uses codex default when the pane is on the codex provider", async () => {
    // The fallback table maps each provider to its own default. A
    // pane on codex must not get seeded with the claude default.
    const codexPane = {
      ...pane,
      thread_id: "thread-x",
      provider: "codex" as const,
    };
    render(<AgentChatPane pane={codexPane} />);
    await act(async () => {});
    await waitFor(() => expect(setModelMock).toHaveBeenCalled());
    const [, model] = setModelMock.mock.calls[0];
    expect(model).toBe("gpt-5.4");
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

  it("persists the model on a picker change (fire-and-forget)", async () => {
    const existingPane = { ...pane, thread_id: "thread-x" };
    const { container } = render(<AgentChatPane pane={existingPane} />);
    await act(async () => {});
    const btn = container.querySelector(
      '[data-testid="model-change"]',
    ) as HTMLButtonElement;
    btn.click();
    await waitFor(() =>
      expect(agentChatUpdateSessionConfig).toHaveBeenCalled(),
    );
    const [threadId, config] = vi.mocked(agentChatUpdateSessionConfig).mock
      .calls[0];
    expect(threadId).toBe("thread-x");
    expect(config).toMatchObject({ model: "claude-sonnet-4-6" });
  });

  it("persists the context window on a picker change", async () => {
    const existingPane = { ...pane, thread_id: "thread-x" };
    const { container } = render(<AgentChatPane pane={existingPane} />);
    await act(async () => {});
    const btn = container.querySelector(
      '[data-testid="context-window-change"]',
    ) as HTMLButtonElement;
    btn.click();
    await waitFor(() =>
      expect(agentChatUpdateSessionConfig).toHaveBeenCalledWith("thread-x", {
        context_window: "1m",
      }),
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
    // Omitting `_meta.reasoningEffort` on Grok's session/set_model makes
    // the CLI resolve its current catalogue default for this model.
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
        // We own this pane and just stopped its session: name the thread
        // it is still bound to so the backend's claim check lets our own
        // re-start through while still refusing another client's.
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
    // `grok_model_restart_required` recovery depends on the restart helper
    // to make the pick real. When the helper declines — another restart
    // owns the session — the optimistic pick must not be left showing a
    // model the native session never accepted.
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
    // Hold the provider switch open so its restart guard is still owned
    // when the stale model change reports back.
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

  it("does not expose Plan or Ask as client-controlled Grok modes", async () => {
    currentSliceOverrides = {
      "thread-x": { model: "grok-4.6", permissionMode: "agent" },
    };
    const { getByTestId } = render(<AgentChatPane pane={grokPane} />);
    await act(async () => {});

    fireEvent.click(getByTestId("mode-activate-plan"));
    fireEvent.click(getByTestId("mode-activate-ask"));

    expect(agentChatSetPermissionMode).not.toHaveBeenCalled();
    expect(agentChatStartSession).not.toHaveBeenCalled();
    expect(agentChatStopSession).not.toHaveBeenCalled();
    expect(setModeMock).not.toHaveBeenCalled();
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
    },
  );

  it("blocks a silent restart while the interrupt is still in flight, and allows one once it settles", async () => {
    // The auto-heal effects (stale Fast mode, retired Grok model) call the
    // restart helper from a capability tick, not from a click — so nothing
    // upstream guarantees the user isn't mid-Stop. If a restart slipped
    // through here, Stop's own `finally` would clear `restarting` and hand
    // the composer back a "ready" session that is still being rebuilt.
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

    // The guard is released, not leaked: the same picker change works
    // normally once the interrupt has settled.
    fireEvent.click(getByTestId("context-window-change"));
    await waitFor(() =>
      expect(agentChatStopSession).toHaveBeenCalledWith("claude", "thread-x"),
    );
  });

  // Stop has to be an escape hatch when there was no live session to stop.
  // The command reports that as `false` — NOT a rejection: a dead session
  // is swallowed into `Ok` so a stale Stop click cannot toast. Without a
  // local settle the pane is trapped: no provider settlement event is
  // coming, `streaming` stays true, which hides the Continue chip and
  // re-renders a Stop button that can never do anything. This matters most
  // for a run the liveness probe is holding open on a subagent that never
  // reported a terminal snapshot.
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

  // The other direction, and the one the escape hatch must NOT take. A
  // rejection is a transport/gating failure — a busy sidecar answering
  // `interrupt RPC failed`, a registry miss — and the turn may still be
  // streaming. Settling on it clears `streaming` for the rest of the turn
  // (only a fresh `running` re-arms it), so text keeps arriving into a
  // transcript with no spinner and no Stop button.
  it("does not settle the thread when the interrupt rejects", async () => {
    applyEventMock.mockClear();
    vi.mocked(agentChatInterruptTurn)
      .mockClear()
      .mockRejectedValue(new Error("rpc error: interrupt RPC failed"));

    const { getByTestId } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(getByTestId("composer-stop"));

    await waitFor(() => expect(agentChatInterruptTurn).toHaveBeenCalled());
    // Flush the rejection's catch/finally so "never settled" is a real
    // observation rather than an assertion that simply ran too early.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(applyEventMock).not.toHaveBeenCalledWith(
      "thread-x",
      expect.objectContaining({ type: "session_state_changed" }),
    );
  });

  it("leaves settling to the provider when the interrupt succeeds", async () => {
    applyEventMock.mockClear();
    vi.mocked(agentChatInterruptTurn).mockClear().mockResolvedValue(true);

    const { getByTestId } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(getByTestId("composer-stop"));

    await waitFor(() => expect(agentChatInterruptTurn).toHaveBeenCalled());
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
    // The backend switch stops the old provider itself.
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

  it("removing Ask pill with prior bypassPermissions restarts the session — does NOT call agentChatSetPermissionMode", async () => {
    currentSliceOverrides = {
      "thread-x": {
        mode: "ask",
        modePriorPermissionMode: "bypassPermissions",
        permissionMode: "plan", // session is currently in plan
        sessionLaunchMode: "plan",
      },
    };

    const { container } = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    const removeBtn = container.querySelector(
      '[data-testid="mode-remove"]',
    ) as HTMLButtonElement;
    removeBtn.click();
    // restartSessionWith fires-and-forgets an async IIFE — yield once
    // to let the agentChatStartSession await resolve.
    await Promise.resolve();
    await Promise.resolve();

    // The bug we are guarding against: live setter would reject with
    // "Cannot set permission mode to bypassPermissions because the
    // session was not launched with --dangerously-skip-permissions".
    expect(agentChatSetPermissionMode).not.toHaveBeenCalled();
    // Silent restart re-launches with the prior mode in launch params
    // so the SDK re-applies `--dangerously-skip-permissions`.
    expect(agentChatStartSession).toHaveBeenCalled();
    const startInput = vi.mocked(agentChatStartSession).mock.calls[0][2];
    expect(startInput.thread_id).toBe("thread-x");
    expect(startInput.permission_mode).toBe("bypassPermissions");
    // UI snap: slice.permissionMode flips immediately, slice.mode
    // returns to "default", priorPermissionMode is cleared.
    expect(setPermissionModeMock).toHaveBeenCalledWith(
      "thread-x",
      "bypassPermissions",
    );
    expect(setModeMock).toHaveBeenCalledWith("thread-x", "default");
    expect(setModePriorMock).toHaveBeenCalledWith("thread-x", null);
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

    const sendWith = async (mode: "plan" | "default") => {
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
    // With the pill off the send names the thread's own mode, leaving Plan.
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
    // No permission change, restart or persisted "plan" at any point.
    expect(agentChatSetPermissionMode).not.toHaveBeenCalled();
    expect(agentChatStopSession).not.toHaveBeenCalled();
    expect(agentChatStartSession).not.toHaveBeenCalled();
    expect(setPermissionModeMock).not.toHaveBeenCalled();
  });

  describe("leaving Plan through Ask or Debug restores the mode Plan was entered from", () => {
    // Setters write back into the mocked store, so one render can walk the
    // whole Shift+Tab cycle the way the real store would.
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
          mode: "ask",
          modePriorPermissionMode: "bypassPermissions",
          permissionMode: "bypassPermissions",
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
      // Pressed again before OpenCode answered: must not start a second change.
      await click(container, "mode-remove");
      await act(async () => finish());

      expect(vi.mocked(agentChatSetPermissionMode)).toHaveBeenCalledTimes(1);
      expect(currentSliceOverrides["thread-x"]?.mode).toBe("debug");
    });

    it("OpenCode: Ask → Debug (the Shift+Tab cycle) leaves Plan first", async () => {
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
    // The pill flips the LIVE session to read-only "plan" (in-memory
    // only), but `agent_chat_set_permission_mode` just wrote "plan" to
    // the DB row. Without the re-persist, a restart auto-resumes a
    // read-only "plan" session with the pill gone and the prior mode
    // unrecoverable. The handler must write the user's DURABLE mode back
    // to the DB.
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

// ─────────────────────────────────────────────────────────────────────
// Cursor — the first provider that combines real permission modes with
// PER-TURN granularity, and the first whose plan approval is a blocking
// RPC rather than a synthetic follow-up turn.
// ─────────────────────────────────────────────────────────────────────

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
    // Persisting alone stranded the choice: every sendTurn call site
    // passes `permission_mode_override: null`, so flipping Full access →
    // Ask first never reached the adapter and the picker lied for the
    // rest of the session.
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
    // Per-turn granularity means no session teardown.
    expect(agentChatStopSession).not.toHaveBeenCalled();
    expect(agentChatStartSession).not.toHaveBeenCalled();
  });

  it("accepting a Cursor plan drops the read-only Plan pill and restores the prior mode", async () => {
    // Answering the create_plan RPC is consent to IMPLEMENT the plan.
    // Leaving `mode: "plan"` in the slice kept the composer showing the
    // read-only Plan pill while Cursor edited files.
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
    // Cursor applies the mode live — no restart, and no synthetic
    // "Proceed with the plan." turn (the RPC answer is the go-ahead).
    expect(agentChatStopSession).not.toHaveBeenCalled();
    expect(agentChatSendTurn).not.toHaveBeenCalled();
  });

  it("sanitizes a foreign stashed mode against Cursor's own table", async () => {
    // A thread handed over from Claude carries Claude's vocabulary in
    // `modePriorPermissionMode`. Restoring it verbatim made the adapter
    // reject the mode and the session stayed read-only.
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
        // Cursor's advertised default, not Claude's Full-access spelling.
        "agent",
      ),
    );
  });

  it("keeps the Plan pill when the live mode change fails", async () => {
    // Clearing the pill first would unlock the composer while the
    // session was still read-only — the desync this branch exists to
    // prevent, inverted.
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
    // The pill survives: mode stays "plan" and the stash is not dropped,
    // so the user can retry (or exit via the pill) instead of facing a
    // composer that lies about being writable.
    expect(setModeMock).not.toHaveBeenCalledWith("thread-x", "default");
    expect(setModePriorMock).not.toHaveBeenCalledWith("thread-x", null);
  });
});

// ─────────────────────────────────────────────────────────────────────
// Stage 6 — Debug-mode cleanup affordances. These tests cover the
// grep-on-mount hook that seeds hasDebugActivity, the exit-dialog
// branch on pill-removal, the cleanup turn synthesis, and the banner
// visibility gate.
// ─────────────────────────────────────────────────────────────────────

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

  it("grep-on-mount fires with the workspace project root and CODEMUX_DEBUG pattern", async () => {
    render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await Promise.resolve();
    expect(grepCountPattern).toHaveBeenCalledWith(
      "/home/user",
      "CODEMUX_DEBUG",
    );
  });

  it("grep-on-mount with hits flips hasDebugActivity true and marks resolved", async () => {
    vi.mocked(grepCountPattern).mockResolvedValue(3);
    render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    await Promise.resolve();
    await Promise.resolve();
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
    // Cancel keeps the pill: setMode("default") never fires for this thread.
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

  it("Debug-pill removal — Remove markers path fires the cleanup turn and clears hasDebugActivity", async () => {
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
    lastDebugExitOnChoose?.("cleanup");
    // Two awaits for setMode + send-turn promise + finally.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Cleanup flips slice.mode to default first so the wrapper isn't
    // re-applied to the cleanup prompt itself, then sends the turn.
    expect(setModeMock).toHaveBeenCalledWith("thread-x", "default");
    expect(agentChatSendTurn).toHaveBeenCalled();
    const [, sendInput] = vi.mocked(agentChatSendTurn).mock.calls[0];
    expect(sendInput.text).toContain("CODEMUX_DEBUG");
    expect(setHasDebugActivityMock).toHaveBeenCalledWith("thread-x", false);
  });

  it("DebugCleanupBanner only renders when mode=debug AND hasDebugActivity AND debugActivityResolved", async () => {
    // Combo 1: all three true → banner visible.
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

    // Combo 2: resolution still pending → banner hidden.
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

    // Combo 3: mode=debug, resolved=true, but hasDebugActivity=false
    // (no markers in workspace) → banner hidden.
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

    // Combo 4: mode=default with markers → still hidden (banner is
    // strictly debug-mode-only — it's an exit affordance, not a global
    // janitor).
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
    // Slow-walk the send-turn promise so the second click definitely
    // lands while the first is still in flight.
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
    // Two synchronous clicks — same tick. The ref guard must reject
    // the second.
    banner.click();
    banner.click();
    expect(agentChatSendTurn).toHaveBeenCalledTimes(1);
    sendDeferred.resolve?.({ turn_id: "turn-done", queued_id: null });
  });

  it("cleanup ordering: setMode('default') is called BEFORE agentChatSendTurn so the wrapper does not re-instruct", async () => {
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

    const setModeIdx = callOrder.indexOf("setMode(default)");
    const sendTurnIdx = callOrder.indexOf("agentChatSendTurn");
    expect(setModeIdx).toBeGreaterThanOrEqual(0);
    expect(sendTurnIdx).toBeGreaterThanOrEqual(0);
    expect(setModeIdx).toBeLessThan(sendTurnIdx);
  });

  it("grep cancellation: the cancelled-flag cleanup prevents stale slice writes after unmount", async () => {
    // Hold the grep promise so we can unmount BEFORE it resolves.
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
    // Effect ran and called setDebugActivityResolved(threadId, false)
    // synchronously to mark "in flight". Clear the spy so we only
    // observe writes that happen AFTER unmount.
    setHasDebugActivityMock.mockClear();
    setDebugActivityResolvedMock.mockClear();
    unmount();
    // Now resolve the grep — the cleanup ran, `cancelled` is true,
    // and neither setter should fire.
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
  it.each(["queue", "steer", "interrupt"])("sends /%s as delivery metadata, not provider prompt text", async (delivery) => {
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
    await submit("/btw anything", { provider: "cursor" as never });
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

  it("refuses image attachments and keeps the draft", async () => {
    currentMessages = [];
    currentSliceOverrides = { "thread-x": {
      inputDraft: "/workflow review this screenshot",
      stagedAttachments: [{ id: "img", kind: "image", ref: "shot.png", metadata: { label: "shot.png" } }],
    } };
    const view = render(<AgentChatPane pane={pane} />);
    await act(async () => {});
    fireEvent.click(view.container.querySelector('[data-testid="composer-submit"]')!);
    await act(async () => {});
    expect(workflowMocks.launch).not.toHaveBeenCalled();
    expect(agentChatSendTurn).not.toHaveBeenCalled();
    expect(setInputDraftMock).not.toHaveBeenCalledWith("thread-x", "");
  });

  it("refuses an attachment that is still loading instead of dropping it", async () => {
    currentMessages = [];
    currentSliceOverrides = { "thread-x": {
      inputDraft: "/workflow review @!509",
      stagedAttachments: [{ id: "pr", kind: "pr", ref: "!509", metadata: { label: "#509", isLoading: true, fetchedAt: Date.now() } }],
    } };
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
