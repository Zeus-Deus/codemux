import { DeliveryAttention } from "./DeliveryAttention";
import { useDurableTasks } from "@/lib/agent-chat/durable-tasks";
import { SERVICE_TIER_FALLBACK_PREFIX } from "@/lib/agent-chat/runtime-notice";
import { resolveServiceTier } from "@/lib/agent-chat/model-resolution";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { isTouchScreen } from "@/lib/focus-return";
import { isAutomaticNewChatProvider, resolveNewChatModelDefaults } from "@/lib/agent-chat/new-chat-defaults";
import { deliveryForTurn, parseMessageDelivery, STEERING_UNAVAILABLE } from "@/lib/agent-chat/message-delivery";
import { AsyncQuestionPanel } from "./AsyncQuestionPanel";
import { useNativeCapabilities } from "./use-native-capabilities";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useAgentChatEvents } from "@/hooks/use-agent-chat-events";
import { useRemoteReconnectEpoch } from "@/remote/remote-connection-store";
import { useAgentChatTurnCheckpoints } from "@/hooks/use-agent-chat-turn-checkpoints";
import { useAttachSessionHandoff } from "@/hooks/use-attach-session-handoff";
import { useTauriEvent } from "@/hooks/use-tauri-event";
import {
  planCapabilityCompatReset,
  planEffortChange,
  planModelChange,
  planPermissionModeChange,
  planSubmit,
} from "@/lib/agent-chat/chat-pane-plans";
import { defaultPermissionModeForProvider } from "@/lib/agent-chat/capability-defaults";
import {
  buildAttachmentBlock,
  buildFileResolvedContent,
  buildFolderResolvedContent,
  buildImageDisplaySources,
  buildImageRefs,
  buildIssueResolvedContent,
  buildPrResolvedContent,
  imageAttachmentIds,
  unstagedImageAttachments,
} from "@/lib/agent-chat/attachment-block";
import {
  awaitImageStaging,
  beginImageStaging,
  discardStagedImage,
} from "@/lib/agent-chat/image-staging";
import { activeAttachments } from "@/lib/agent-chat/attachment-tokens";
import {
  hydrateThreadByCursor,
  resolveThreadRunLive,
} from "@/lib/agent-chat/cursor-hydrate";
import { markPaneReady } from "@/lib/perf/interaction-trace";
import {
  QueuedTurnsList,
  useQueuedTurnEditor,
  useSavedQueueRestore,
} from "@/components/chat/queued-turn-controls";
import { withoutQueuedTurns } from "@/lib/agent-chat/queue-edits";
import {
  enqueueAgentChatEvent,
  flushAgentChatEvents,
} from "@/lib/agent-chat/event-batcher";
import { contextUsageForProvider, resolveContextWindowTokens } from "@/lib/agent-chat/context-usage";
import { applyAllPrefixes } from "@/lib/agent-chat/mode-prefix";
import { turnPermissionOverride } from "@/lib/agent-chat/mode-compatibility";
import {
  resolveSkillSelection,
  skillsForProvider,
} from "@/lib/agent-chat/skill-tokens";
import { useCustomAcp, selectedAcpCatalog } from "@/stores/custom-acp-store";
import { selectActiveSkills, useSkillsStore } from "@/stores/skills-store";
import type {
  ChatViewItem,
  PermissionRequestItem,
} from "@/lib/agent-chat/types";
import { findSubagentView, subagentLocations } from "@/lib/agent-chat/subagents";
import { taskChipSummary } from "@/lib/agent-chat/task-summary";
import { hasUltrathinkInBodyText } from "@/lib/agent-chat/ultrathink";
import { basename } from "@/lib/path";
import { ATTACHMENT_HARD_LIMIT } from "@/lib/agent-chat/attachment-limits";
import { metadataFromSessionContext } from "@/lib/agent-chat/session-handoff";
import { resumeCursorForSession } from "@/lib/agent-chat/session-history";
import { switchRefusal } from "@/lib/agent-chat/provider-switch";
import { utilitySelectionFromStores } from "@/lib/utility-agent";
import { toast } from "@/lib/toast";
import { COPY_FAILED_MESSAGE, copyToClipboard } from "@/lib/clipboard";
import { goalLastActivity, resolveThreadGoal } from "@/lib/agent-chat/goal";
import { buildGoalPhrases } from "@/lib/agent-chat/slash-commands";
import {
  selectProviderCommands,
  useProviderCommandsStore,
} from "@/stores/provider-commands-store";
import {
  selectActiveWorkspaceId,
  findWorkspaceIdForPane,
  useAppStore,
  useHomeDir,
} from "@/stores/app-store";
import {
  DEFAULT_THREAD_PERMISSION_MODE,
  registerMountedThread,
  useAgentChatStore,
  type Attachment,
  type ChatMode,
} from "@/stores/agent-chat-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useConversationSearchStore } from "@/stores/conversation-search-store";
import { useUIStore } from "@/stores/ui-store";
import { useShallow } from "zustand/react/shallow";
import {
  refreshProviderCapabilitiesForIntent,
  selectModel,
  useProviderCapabilities,
} from "@/stores/provider-capabilities-store";
import { useProviderRuntimeIntent } from "@/stores/provider-runtime-intent-store";
import {
  agentChatCancelQueuedTurn,
  agentChatCancelSavedQueuedTurn,
  agentChatCancelUsageResume,
  agentChatResumeAfterUsageLimit,
  agentChatSendQueuedTurnNow,
  agentChatGetSession,
  agentChatGetSessionContext,
  agentChatInterruptTurn,
  agentChatListMessagesAfter,
  agentChatListSessions,
  agentChatRevertTurnCheckpoint,
  agentChatUndoTurnRevert,
  agentChatRespondToRequest,
  agentChatSendTurn,
  agentChatSetServiceTier,
  agentChatSetModel,
  agentChatSetPermissionMode,
  agentChatStartSession,
  agentChatSwitchProvider,
  agentChatStopMonitoring,
  agentChatStopSession,
  agentChatUpdateSessionConfig,
  getGithubIssueByPath,
  getGithubPrByPath,
  getGithubPrDiffByPath,
  grepCountPattern,
  primeChatMcp,
  readFileForAttachment,
  readFolderForAttachment,
  type AgentChatSessionConfigUpdate,
  type AgentChatSessionRecord,
  type AgentChatTurnCheckpointRecord,
} from "@/tauri/commands";
import { fetchProviderAuth } from "@/lib/provider-auth";
import { autoNameWorkspace } from "@/lib/agent-chat/materialize";
import { capabilityDefaults } from "@/lib/agent-chat/capability-defaults";
import {
  onAgentChatTurnCheckpointReverted,
  withRetainedImages,
  type AgentChatEventPayload,
  type AgentChatTurnCheckpointRevertedPayload,
  type ApprovalDecision,
} from "@/tauri/events";
import type {
  AgentChatProviderKind,
  FileMatch,
  FolderMatch,
  GitHubIssue,
  PaneNodeSnapshot,
  PullRequestInfo,
} from "@/tauri/types";

import { createPaneLoader } from "@/components/ui/lazy-boundary";
import { ChatForkProvider } from "./ChatFork";
import { DelegateTaskDialog } from "./DelegateTaskDialog";
import { RemoteTaskDetail } from "./RemoteTaskDetail";
import { projectRemoteTasks } from "./remote-task-projection";
import { latestTranscriptEventId, projectChatWorkflows } from "./chat-workflow-projection";
import { launchChatWorkflow } from "@/components/workflows/launch-chat-workflow";
import { workflowAttachmentProblem } from "@/lib/workflows/workflow-attachments";
import { useWorkflowsAvailable } from "@/components/workflows/use-workflows-available";
import { parseWorkflowCommand } from "@/lib/workflows/workflow-settings";
import { askSideQuestion } from "@/lib/agent-chat/side-chat-launch";
import { parseBtwCommand } from "@/lib/agent-chat/side-chat";
import { useWorkflowUIStore, type ChatWorkflowLink } from "@/stores/workflow-ui-store";
import type { RemoteTaskScope } from "./remote-task-context";
import { useDelegationTasks } from "@/stores/delegation-store";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { ChatHomeLanding } from "./ChatHomeLanding";
import { TranscriptSkeleton } from "./TranscriptSkeleton";
import { ProviderStatusNotice } from "./ProviderStatusNotice";
import { ProviderUpdateNotice } from "./ProviderUpdateNotice";
import {
  formatProviderError,
  grokModelChangeRequiresRestart,
  parsePaneAlreadyBound,
} from "@/lib/agent-chat/provider-error";
import { useProviderHealth } from "@/stores/provider-health-store";
import { Composer as ChatComposer } from "./Composer";
import { Button } from "@/components/ui/button";
import { ComposerStrip, type StripGoal } from "./ComposerStrip";
import {
  approvalOccupant,
  queuedMessages,
  sessionErrorOccupant,
  useDelegationOccupant,
  childInputOccupant,
  useMonitoringOccupant,
  useSubagentOccupant,
  useUsageLimitOccupant,
  remoteTasksOccupant,
} from "./use-composer-strip-occupants";
import { openDelegatedChat, stopDelegatedTask } from "./delegation-actions";
import { openSubagent } from "./subagent-navigation";
import { DebugCleanupBanner } from "./DebugCleanupBanner";
import { DebugExitDialog, type DebugExitChoice } from "./DebugExitDialog";
import {
  type AskUserQuestionOutput,
  ComposerPendingInputPanel,
  USER_INPUT_SKIPPED_MESSAGE,
} from "./ComposerPendingInputPanel";
import { SecretRequestPanel } from "./SecretRequestCard";
import { useSecretRequests } from "@/hooks/use-secret-requests";
import { questionAnswerText } from "./QuestionForm";
import type { SendAnchorRequest } from "./send-scroll-state";
import { defaultModelForProvider } from "./pickers/ModelPicker";
import type { ActivePillMode } from "./pickers/ModeTab";
import { ComposerContextRow } from "./ComposerContextRow";
import { MobileComposerChips } from "@/components/mobile/mobile-composer-chips";
import { RevertTurnDialog } from "./revert-turn-dialog";
import {
  captureRevertedPrompt,
  findRevertedUserMessage,
  mergeRevertedDraft,
} from "./reverted-prompt";
import { randomUUID } from "@/lib/uuid";

const Composer = memo(ChatComposer);

const useConversationViews = createPaneLoader(async () => {
  const [{ ChatTranscript }, { ThreadSubagentView }] = await Promise.all([
    import("./ChatTranscript"),
    import("./SubagentView"),
  ]);
  return { ChatTranscript, ThreadSubagentView };
});

type AgentChatPaneNode = Extract<PaneNodeSnapshot, { kind: "agent_chat" }>;

const ENABLE_PROVIDER_PICKER = true;

const CONTEXT_USAGE_PROVIDER_LABELS: Record<AgentChatProviderKind, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  grok: "Grok",
  antigravity: "Antigravity",
  hermes: "Hermes",
  acp: "Custom agent",
  opencode: "OpenCode",
};

const STALE_ATTACHMENT_THRESHOLD_MS = 60_000;

function draftAfterFailedSend(sent: string, current: string): string {
  return current.trim() === sent ? current : mergeRevertedDraft(sent, current);
}

const CLEANUP_PROMPT = `Search for \`CODEMUX_DEBUG\` across the project and remove every line containing that marker. Also remove any surrounding debug-only scaffolding (variable declarations, imports) that were added solely to support those markers. After removing, run a final grep to verify zero matches remain.`;

export function detectAnimatedGif(buffer: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buffer);
  let frameCount = 0;
  for (let i = 0; i < bytes.length - 3; i++) {
    if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9 && bytes[i + 2] === 0x04) {
      frameCount++;
      if (frameCount > 1) return true;
    }
  }
  return false;
}

const LOCAL_IMPORT_RESUME_ERROR = "local_import_resume_failed: ";

export function AgentChatPane({ pane, active = false }: { pane: AgentChatPaneNode; active?: boolean }) {
  const mobile = useMobileLayout();
  const initialProvider: AgentChatProviderKind = pane.provider ?? "claude";
  const [provider, setProvider] =
    useState<AgentChatProviderKind>(initialProvider);
  const providerRuntimeIntent = useProviderRuntimeIntent(
    (state) => state.providers[provider] === true,
  );
  const observeProviderRuntimeIntent = useProviderRuntimeIntent(
    (state) => state.observe,
  );
  const [threadId, setThreadId] = useState<string | null>(pane.thread_id);
  const [pendingAcpThreadId] = useState(() => initialProvider === "acp" ? `chat-${pane.pane_id}-acp-${randomUUID()}` : "");
  const pendingAcpAgentId = useCustomAcp(s => s.selections[pendingAcpThreadId]);
  const [pendingAcpModel, setPendingAcpModel] = useState<string | null>(null);
  const [sessionMetadata, setSessionMetadata] = useState<{
    threadId: string;
    imported: boolean;
    error: string | null;
  } | null>(null);
  const [metadataRetry, setMetadataRetry] = useState(0);
  const startupThreadRef = useRef<string | null>(null);
  // Thread-keyed and fail-closed: cached models are not proof of provenance.
  // Include the incoming pane binding so a switch cannot expose the old composer.
  const metadataReady = !threadId || (sessionMetadata?.threadId === threadId && !sessionMetadata.error);
  const importedConversation = !!threadId && sessionMetadata?.threadId === threadId && sessionMetadata.imported;
  const conversationWritable = metadataReady && (!pane.thread_id || pane.thread_id === threadId);
  const allowRuntimeIntent = conversationWritable && !importedConversation;
  const [importResumeFailure, setImportResumeFailure] = useState<{ threadId: string; message: string } | null>(null);
  useEffect(() => {
    if (!allowRuntimeIntent || !providerRuntimeIntent) return;
    void refreshProviderCapabilitiesForIntent(provider);
  }, [allowRuntimeIntent, providerRuntimeIntent, provider]);
  const [pendingSessionDraft, setPendingSessionDraft] = useState("");
  const pendingSessionDraftRef = useRef("");
  const conversationSearchJumpRequest = useConversationSearchStore((state) =>
    state.target?.threadId === threadId ? state.target : null,
  );
  const clearConversationSearchJump = useConversationSearchStore(
    (state) => state.clearHandled,
  );
  const turnCheckpoints = useAgentChatTurnCheckpoints(threadId);
  const turnCheckpointByNonce = useMemo(() => {
    const byNonce = new Map<string, AgentChatTurnCheckpointRecord>();
    for (const checkpoint of turnCheckpoints) {
      if (checkpoint.client_nonce) {
        byNonce.set(checkpoint.client_nonce, checkpoint);
      }
    }
    return byNonce;
  }, [turnCheckpoints]);
  const [revertTarget, setRevertTarget] =
    useState<AgentChatTurnCheckpointRecord | null>(null);
  const [revertingTurnIndex, setRevertingTurnIndex] = useState<number | null>(
    null,
  );
  const [sessionStartedAt, setSessionStartedAt] = useState<number | undefined>(
    undefined,
  );
  const [starting, setStarting] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const restartInFlightRef = useRef(false);
  const [isSending, setIsSending] = useState(false);
  const localSendFocusRef = useRef(false);
  const sendInFlightRef = useRef(false);

  const [debugExitDialog, setDebugExitDialog] = useState<{
    resolve: (choice: DebugExitChoice) => void;
  } | null>(null);
  const [cleanupInFlight, setCleanupInFlight] = useState(false);
  const cleanupInFlightRef = useRef(false);

  const fallbackCwd = useAppStore((s) => {
    if (!s.appState) return null;
    const ws = s.appState.workspaces.find(
      (w) => w.workspace_id === selectActiveWorkspaceId(s),
    );
    return ws?.cwd ?? null;
  });
  const cwd = pane.cwd ?? fallbackCwd;

  const [repoSupported, setRepoSupported] = useState<boolean | null>(null);
  const [providerCliInstalled, setProviderCliInstalled] = useState<
    boolean | null
  >(null);
  const [providerAuthenticated, setProviderAuthenticated] = useState<
    boolean | null
  >(null);
  useEffect(() => {
    if (!cwd) {
      setRepoSupported(false);
      setProviderCliInstalled(null);
      setProviderAuthenticated(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const status = await fetchProviderAuth(cwd);
      if (cancelled) return;
      setRepoSupported(status.supported);
      setProviderCliInstalled(status.installed);
      setProviderAuthenticated(status.installed && status.authenticated);
    })();
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  useEffect(() => {
    if (pane.thread_id && pane.thread_id !== threadId) {
      setThreadId(pane.thread_id);
    }
  }, [pane.thread_id, threadId]);

  // Session startup persists provider + thread as one backend binding. Keep
  // the pane-local router in sync with that authoritative snapshot so a
  // successful provider handoff (or an external state refresh immediately
  // after it) cannot leave callbacks closed over the previous adapter.
  useEffect(() => {
    if (pane.provider) {
      setProvider(pane.provider);
    }
  }, [pane.provider]);

  const workspaceIdForPane = useAppStore((s) =>
    findWorkspaceIdForPane(s, pane.pane_id),
  );
  const promotedDraftThreadId = useChatDraftStore((s) => {
    if (!workspaceIdForPane) return null;
    // Match must be both workspace AND pane-scoped. A pure workspace
    // match would hand the FIRST pane's threadId to a freshly-created
    // SECOND pane in the same workspace (e.g. a Chat Agent preset
    // click on a workspace already hosting a chat), making the two
    // panes mirror the same Zustand slice. CLI panes don't have this
    // problem because each gets a uniquely-minted `session_id` —
    // chats need the equivalent invariant scoped per pane id.
    const match = Object.values(s.draftsById).find(
      (d) =>
        d.promotedTo?.workspaceId === workspaceIdForPane &&
        d.promotedTo.paneId === pane.pane_id,
    );
    return match?.threadId ?? null;
  });
  const promotionFocusConsumedRef = useRef(false);
  const focusComposerAfterPromotion =
    conversationWritable &&
    promotedDraftThreadId !== null &&
    threadId === promotedDraftThreadId &&
    !promotionFocusConsumedRef.current;
  useEffect(() => {
    if (focusComposerAfterPromotion) {
      promotionFocusConsumedRef.current = true;
    }
  }, [focusComposerAfterPromotion]);
  const recoveryDraft = useChatDraftStore(
    useShallow((s) => {
      if (!workspaceIdForPane) return null;
      const match = Object.values(s.draftsById).find(
        (d) =>
          d.promotedTo === null &&
          d.materializedTo?.workspaceId === workspaceIdForPane &&
          d.materializedTo.paneId === pane.pane_id,
      );
      if (!match || !match.materializedTo) return null;
      return {
        draftId: match.draftId,
        threadId: match.threadId,
        paneId: match.materializedTo.paneId,
        workspaceId: match.materializedTo.workspaceId,
        provider: match.provider,
        model: match.model,
        permissionMode: match.permissionMode,
        effort: match.effort,
        contextWindow: match.contextWindow,
        serviceTier: match.serviceTier ?? "default",
        importedHistoryThreadId: match.importedHistoryThreadId,
      };
    }),
  );
  const markDraftPromoted = useChatDraftStore((s) => s.markPromoted);
  const clearDraft = useChatDraftStore((s) => s.clearDraft);
  const homeDir = useHomeDir();
  const providerUpdatesRemote = useAppStore((s) => !!s.appState?.workspaces.find(
    (w) => w.workspace_id === (workspaceIdForPane ?? selectActiveWorkspaceId(s)),
  )?.host_id);
  const workspaceProjectRoot = useAppStore((s) => {
    if (!s.appState) return null;
    const ws = s.appState.workspaces.find(
      (w) =>
        w.workspace_id ===
        (workspaceIdForPane ?? selectActiveWorkspaceId(s)),
    );
    return ws?.project_root ?? ws?.cwd ?? null;
  });
  const workspaceProviderKind = useAppStore((s) => {
    if (!s.appState) return null;
    const ws = s.appState.workspaces.find(
      (w) =>
        w.workspace_id ===
        (workspaceIdForPane ?? selectActiveWorkspaceId(s)),
    );
    return ws?.provider_kind ?? null;
  });
  const isHomeWorkspace = homeDir !== null && workspaceProjectRoot === homeDir;
  const paneWorkspaceId = useAppStore(
    (s) => workspaceIdForPane ?? selectActiveWorkspaceId(s) ?? null,
  );
  const workflowsAvailable = useWorkflowsAvailable(paneWorkspaceId);
  useEffect(() => {
    if (!threadId) {
      markPaneReady("agent-chat", {
        target: paneWorkspaceId ?? undefined,
      });
    }
  }, [threadId, paneWorkspaceId]);
  const rightPanelTab = useUIStore((state) =>
    paneWorkspaceId ? (state.rightPanelTabs?.[paneWorkspaceId] ?? null) : null,
  );
  const toggleRightPanel = useUIStore((state) => state.toggleRightPanel);
  const paneWorkspaceBranch = useAppStore((s) => {
    if (!s.appState) return null;
    const ws = s.appState.workspaces.find(
      (w) =>
        w.workspace_id ===
        (workspaceIdForPane ?? selectActiveWorkspaceId(s)),
    );
    return ws?.git_branch ?? null;
  });

  const ensureThread = useAgentChatStore((s) => s.ensureThread);
  const setInputDraft = useAgentChatStore((s) => s.setInputDraft);
  const commitPendingSessionDraft = useCallback(
    (targetThreadId: string) => {
      const pendingDraft = pendingSessionDraftRef.current;
      if (!pendingDraft) return;
      setInputDraft(targetThreadId, pendingDraft);
      pendingSessionDraftRef.current = "";
      setPendingSessionDraft("");
    },
    [setInputDraft],
  );
  const setStoreModel = useAgentChatStore((s) => s.setModel);
  const setStorePermissionMode = useAgentChatStore((s) => s.setPermissionMode);
  const setSessionLaunchMode = useAgentChatStore((s) => s.setSessionLaunchMode);
  const removeStagedAttachment = useAgentChatStore(
    (s) => s.removeStagedAttachment,
  );
  const addStagedAttachment = useAgentChatStore((s) => s.addStagedAttachment);
  const updateStagedAttachment = useAgentChatStore(
    (s) => s.updateStagedAttachment,
  );
  const clearStagedAttachments = useAgentChatStore(
    (s) => s.clearStagedAttachments,
  );
  const setStoreEffort = useAgentChatStore((s) => s.setEffort);
  const setStoreContextWindow = useAgentChatStore((s) => s.setContextWindow);
  const setStoreServiceTier = useAgentChatStore((s) => s.setServiceTier);
  const setStoreResumeCursor = useAgentChatStore((s) => s.setResumeCursor);
  const setStoreMode = useAgentChatStore((s) => s.setMode);
  const setStoreModePriorPermissionMode = useAgentChatStore(
    (s) => s.setModePriorPermissionMode,
  );
  const setStoreHasDebugActivity = useAgentChatStore(
    (s) => s.setHasDebugActivity,
  );
  const setStoreDebugActivityResolved = useAgentChatStore(
    (s) => s.setDebugActivityResolved,
  );
  const skillsRegistry = useSkillsStore(
    useMemo(() => (s) => selectActiveSkills(s, cwd), [cwd]),
  );
  const migrateThreadId = useAgentChatStore((s) => s.migrateThreadId);
  const appendUserMessage = useAgentChatStore((s) => s.appendUserMessage);
  const removeUserMessageByNonce = useAgentChatStore(
    (s) => s.removeUserMessageByNonce,
  );
  const markRequestResponding = useAgentChatStore(
    (s) => s.markRequestResponding,
  );
  const markRequestPending = useAgentChatStore((s) => s.markRequestPending);
  const markRequestResolved = useAgentChatStore((s) => s.markRequestResolved);

  const native = useNativeCapabilities(provider, threadId, allowRuntimeIntent && providerRuntimeIntent);
  const nativeCapabilities = native.caps;
  const acpCatalog = useCustomAcp(s => selectedAcpCatalog(s, threadId));
  const capabilities = provider === "acp" ? acpCatalog?.capabilities ?? null : nativeCapabilities;

  const storedDraft = useAgentChatStore((s) =>
    threadId ? (s.threads[threadId]?.inputDraft ?? "") : "",
  );
  const draft = threadId && !(startupThreadRef.current === threadId && pendingSessionDraft)
    ? storedDraft : pendingSessionDraft;
  const timeline = useAgentChatStore(
    useShallow((s) => {
      const t = threadId ? s.threads[threadId] : undefined;
      return {
        messages: t?.messages ?? EMPTY_MESSAGES,
        streaming: t?.streaming ?? false,
        compacting: t?.compacting ?? false,
        stalled: t?.stalled ?? null,
        interrupted: t?.interrupted ?? false,
        activeTurnId: t?.activeTurnId ?? null,
      };
    }),
  );
  const { messages, streaming, compacting, stalled, interrupted, activeTurnId } = timeline;
  const settings = useAgentChatStore(
    useShallow((s) => {
      const t = threadId ? s.threads[threadId] : undefined;
      return {
        model: t?.model ?? null,
        permissionMode: t?.permissionMode ?? null,
        effort: t?.effort ?? null,
        contextWindow: t?.contextWindow ?? null,
        serviceTier: t?.serviceTier ?? "default",
        mode: t?.mode ?? ("default" as ChatMode),
        hasDebugActivity: t?.hasDebugActivity ?? false,
        debugActivityResolved: t?.debugActivityResolved ?? false,
      };
    }),
  );
  const stagedAttachments = useAgentChatStore(
    (s) =>
      (threadId ? s.threads[threadId]?.stagedAttachments : undefined) ??
      EMPTY_ATTACHMENTS,
  );
  const tasks = useAgentChatStore((s) =>
    threadId ? (s.threads[threadId]?.tasks ?? null) : null,
  );
  const taskSummary = useMemo(
    () => taskChipSummary(tasks, streaming),
    [tasks, streaming],
  );
  const handleTasksClick = useCallback(() => {
    if (paneWorkspaceId) toggleRightPanel?.(paneWorkspaceId, "tasks");
  }, [paneWorkspaceId, toggleRightPanel]);

  const delegationAvailable = !isRemoteClient();
  const remoteParentReady = delegationAvailable && allowRuntimeIntent && !(starting && startupThreadRef.current === threadId);
  const remoteTasks = useDelegationTasks(remoteParentReady ? pane.pane_id : null, remoteParentReady ? threadId : null);
  const [delegateDialogThread, setDelegateDialogThread] = useState<string | null>(null);
  const [remoteTaskView, setRemoteTaskView] = useState<{ threadId: string; taskId: string } | null>(null);
  const openRemoteTask = useCallback((taskId: string) => {
    if (threadId && remoteTasks.tasks.some(task => task.id === taskId && task.parent_thread_id === threadId)) {
      setRemoteTaskView({ threadId, taskId });
    }
  }, [threadId, remoteTasks.tasks]);
  const remoteTaskScope = useMemo<RemoteTaskScope>(() => ({
    paneId: pane.pane_id, writable: conversationWritable, onOpen: openRemoteTask,
  }), [pane.pane_id, conversationWritable, openRemoteTask]);
  const chatWorkflowLinks = useWorkflowUIStore((state) => (threadId ? state.chatRuns[threadId] : undefined) ?? NO_CHAT_WORKFLOWS);
  const transcriptMessages = useMemo(
    () => projectChatWorkflows(projectRemoteTasks(withoutQueuedTurns(messages), remoteTasks.tasks), chatWorkflowLinks, threadId),
    [messages, remoteTasks.tasks, chatWorkflowLinks, threadId],
  );
  const viewedRemoteTask = remoteTaskView?.threadId === threadId
    ? remoteTasks.tasks.find(task => task.id === remoteTaskView.taskId) ?? null : null;
  useEffect(() => {
    if (!conversationWritable || delegateDialogThread !== threadId) setDelegateDialogThread(null);
    if (remoteTaskView && remoteTaskView.threadId !== threadId) setRemoteTaskView(null);
  }, [threadId, conversationWritable, delegateDialogThread, remoteTaskView]);

  // Warm the MCP servers once when a fresh (empty) chat pane mounts, so
  // the prime cost overlaps the user composing rather than blocking the
  // first `agent_chat_start_session`. Fire-and-forget; guarded so it runs
  // at most once per pane mount and only for a not-yet-started thread.
  const primedMcpRef = useRef(false);
  useEffect(() => {
    if (!conversationWritable || primedMcpRef.current) return;
    if (messages.length > 0) return;
    primedMcpRef.current = true;
    void primeChatMcp().catch(() => {});
  }, [conversationWritable, messages.length]);

  const [enteredSubagentId, setEnteredSubagentId] = useState<string | null>(null);
  const [focusedChild, setFocusedChild] = useState<string>();
  const [subagentJumpRequest, setSubagentJumpRequest] = useState<{
    cardId: string;
    subagentId?: string;
    nonce: number;
  } | null>(null);
  const enteredSubagent = enteredSubagentId ? findSubagentView(messages, enteredSubagentId) : null;
  useEffect(() => {
    if (enteredSubagentId && !enteredSubagent) setEnteredSubagentId(null);
  }, [enteredSubagentId, enteredSubagent]);

  const handleEnterSubagent = useCallback((subagentId: string, inMain = false) => {
    if (inMain || !paneWorkspaceId) {
      setFocusedChild(undefined);
      setSubagentJumpRequest(null);
      setEnteredSubagentId(subagentId);
    } else if (threadId) {
      openSubagent(paneWorkspaceId, threadId, subagentId, false);
    }
  }, [paneWorkspaceId, threadId]);

  useEffect(() => {
    if (!enteredSubagentId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        setEnteredSubagentId(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enteredSubagentId]);
  const [sendAnchor, setSendAnchor] = useState<SendAnchorRequest | null>(null);
  const sendAnchorNonceRef = useRef(0);
  const requestSendAnchor = useCallback((clientNonce: string) => {
    sendAnchorNonceRef.current += 1;
    setSendAnchor({ clientNonce, nonce: sendAnchorNonceRef.current });
  }, []);
  const clearSendAnchor = useCallback((clientNonce: string) => {
    setSendAnchor((current) =>
      current !== null && current.clientNonce !== clientNonce ? current : null,
    );
  }, []);
  const sendAnchorPositionedNonceRef = useRef<number | null>(null);
  useEffect(() => {
    setSendAnchor(null);
    sendAnchorPositionedNonceRef.current = null;
  }, [threadId]);
  const transcriptStreaming = streaming || isSending;
  const grokConfigurationBusy =
    provider === "grok" && (transcriptStreaming || activeTurnId != null);
  const [hydrationPass, setHydrationPass] = useState(0);
  const lastRevertRefreshRef = useRef<{
    key: string;
    promise: Promise<void>;
  } | null>(null);
  const refreshAfterTurnRevert = useCallback(
    (payload: AgentChatTurnCheckpointRevertedPayload): Promise<void> => {
      const key = `${payload.thread_id}:${payload.turn_index}:${payload.transcript_cutoff_id}`;
      if (lastRevertRefreshRef.current?.key === key) {
        return lastRevertRefreshRef.current.promise;
      }
      const promise = (async () => {
        flushAgentChatEvents(payload.thread_id);
        const rows = await agentChatListMessagesAfter(payload.thread_id, null);
        const runLive = await resolveThreadRunLive(provider, payload.thread_id);
        useAgentChatStore.getState().hydrateThread(payload.thread_id, rows, {
          runLive,
          provider,
        });
        setHydrationPass((pass) => pass + 1);
        setSendAnchor(null);
        sendAnchorPositionedNonceRef.current = null;
      })();
      lastRevertRefreshRef.current = { key, promise };
      return promise;
    },
    [provider],
  );
  useTauriEvent<AgentChatTurnCheckpointRevertedPayload>(
    onAgentChatTurnCheckpointReverted,
    (payload) => {
      if (payload.thread_id !== threadId) return;
      void refreshAfterTurnRevert(payload).catch((error) => {
        console.warn("[agent-chat] failed to refresh reverted transcript:", error);
      });
    },
    [threadId, refreshAfterTurnRevert],
  );
  const handleRequestTurnRevert = useCallback(
    (turnIndex: number) => {
      if (transcriptStreaming) {
        toast.warning("Finish or interrupt the active turn before reverting.");
        return;
      }
      const checkpoint = turnCheckpoints.find(
        (record) => record.turn_index === turnIndex,
      );
      if (checkpoint) setRevertTarget(checkpoint);
    },
    [transcriptStreaming, turnCheckpoints],
  );
  const handleJumpToSubagentCard = useCallback(
    (cardId: string, subagentId?: string) =>
      setSubagentJumpRequest((current) => ({
        cardId,
        subagentId,
        nonce: (current?.nonce ?? 0) + 1,
      })),
    [],
  );

  const showSubagentParent = useCallback((parentId: string | null, childId?: string) => {
    setEnteredSubagentId(parentId);
    setFocusedChild(parentId ? childId : undefined);
    if (parentId) setSubagentJumpRequest(null);
    if (!parentId && childId) {
      const location = subagentLocations(messages).get(childId);
      if (location) handleJumpToSubagentCard(location.cardId, childId);
    }
  }, [messages, handleJumpToSubagentCard]);

  const subagentEnterRequest = useUIStore((s) => s.subagentEnterRequest);
  useEffect(() => {
    if (!subagentEnterRequest || subagentEnterRequest.threadId !== threadId) return;
    if (subagentEnterRequest.subagentId && !findSubagentView(messages, subagentEnterRequest.subagentId)) return;
    showSubagentParent(subagentEnterRequest.subagentId, subagentEnterRequest.childId);
    useUIStore.getState().clearSubagentEnterRequest();
  }, [subagentEnterRequest, messages, showSubagentParent, threadId]);

  const isMonitoring = useAppStore(
    (s) => s.appState?.pane_statuses?.[pane.pane_id] === "monitoring",
  );
  const monitoringReason = useAppStore(
    (s) => s.appState?.manual_monitors?.[pane.pane_id] ?? null,
  );
  const handleStopMonitoring = useCallback(
    () => agentChatStopMonitoring(provider, threadId, pane.pane_id),
    [provider, threadId, pane.pane_id],
  );

  const {
    model,
    effort,
    contextWindow,
    serviceTier,
    mode,
    hasDebugActivity,
    debugActivityResolved,
  } = settings;
  const providerDefaultPermissionMode =
    defaultPermissionModeForProvider(provider);
  const permissionMode =
    settings.permissionMode ??
    providerDefaultPermissionMode ??
    DEFAULT_THREAD_PERMISSION_MODE;
  const activeModel = provider === "acp" ? capabilities?.models.find(m => m.id === model) ?? null : selectModel(capabilities, model);
  const contextUsage = useAgentChatStore((s) =>
    contextUsageForProvider(threadId ? (s.threads[threadId]?.contextUsage ?? null) : null, provider),
  );
  const contextUsageSeedMaxTokens = resolveContextWindowTokens(
    activeModel,
    contextWindow,
  );
  const contextUsageProviderLabel = CONTEXT_USAGE_PROVIDER_LABELS[provider];
  const effortLabelMap = capabilities?.effort_label_map ?? EMPTY_EFFORT_LABELS;
  const permissionModes = capabilities?.permission_modes ?? null;
  const ultrathinkInBodyText = hasUltrathinkInBodyText(draft);

  useEffect(() => {
    if (!threadId) return;
    if (!capabilities) return;
    const plan = planCapabilityCompatReset({
      capabilities,
      currentPermissionMode: permissionMode,
    });
    if (plan.resetPermissionMode !== undefined) {
      setStorePermissionMode(
        threadId,
        plan.resetPermissionMode ??
          providerDefaultPermissionMode ??
          DEFAULT_THREAD_PERMISSION_MODE,
      );
    }
  }, [
    threadId,
    capabilities,
    permissionMode,
    providerDefaultPermissionMode,
    setStorePermissionMode,
  ]);

  const seedAttemptedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!threadId) return;
    if (seedAttemptedRef.current === threadId) return;
    seedAttemptedRef.current = threadId;
    const seedThreadId = threadId;
    const seedProvider = provider;
    let cancelled = false;
    void (async () => {
      let record: AgentChatSessionRecord | null = null;
      let metadataError: string | null = null;
      try {
        record = await agentChatGetSession(seedThreadId);
      } catch (err) {
        // Keep the saved config fallback, but fail closed on send until
        // provenance can be checked. The user can retry in the pane.
        metadataError = String(err instanceof Error ? err.message : err);
      }
      if (cancelled) return;
      setSessionMetadata({ threadId: seedThreadId, imported: record?.imported_from != null, error: metadataError });
      if (record?.imported_from != null) return;
      const current = useAgentChatStore.getState().threads[seedThreadId];
      const modelUntouched = !current || current.model === null;
      if (modelUntouched) {
        setStoreModel(
          seedThreadId,
          record?.model ?? defaultModelForProvider(seedProvider),
        );
      }
      if (record) {
        if (modelUntouched) {
          if (record.effort != null && (!current || current.effort === null))
            setStoreEffort(seedThreadId, record.effort);
          if (
            record.context_window != null &&
            (!current || current.contextWindow === null)
          )
            setStoreContextWindow(seedThreadId, record.context_window);
          if (!current || current.serviceTier === "default")
            setStoreServiceTier(seedThreadId, record.service_tier ?? "default");
        }
        if (
          record.permission_mode != null &&
          (!current ||
            current.permissionMode === DEFAULT_THREAD_PERMISSION_MODE ||
            current.permissionMode ===
              (providerDefaultPermissionMode ?? DEFAULT_THREAD_PERMISSION_MODE))
        )
          setStorePermissionMode(seedThreadId, record.permission_mode);
        if (!current || current.resumeCursor == null)
          setStoreResumeCursor(
            seedThreadId,
            resumeCursorForSession(record),
          );
      }
    })();
    return () => {
      cancelled = true;
      if (seedAttemptedRef.current === threadId) {
        seedAttemptedRef.current = null;
      }
    };
  }, [
    threadId,
    metadataRetry,
    provider,
    setStoreModel,
    setStoreEffort,
    setStoreContextWindow,
    setStoreServiceTier,
    setStorePermissionMode,
    setStoreResumeCursor,
  ]);

  useEffect(() => {
    if (!workspaceIdForPane || !threadId) {
      setSessionStartedAt(undefined);
      return;
    }
    let cancelled = false;
    agentChatListSessions(workspaceIdForPane, cwd)
      .then((records) => {
        if (cancelled) return;
        const record = records.find((r) => r.thread_id === threadId);
        const parsed = record ? Date.parse(record.created_at) : Number.NaN;
        setSessionStartedAt(Number.isNaN(parsed) ? undefined : parsed);
      })
      .catch(() => {
        if (!cancelled) setSessionStartedAt(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceIdForPane, threadId, cwd]);

  useEffect(() => {
    if (!threadId) return;
    if (!workspaceProjectRoot) return;
    let cancelled = false;
    setStoreDebugActivityResolved(threadId, false);
    grepCountPattern(workspaceProjectRoot, "CODEMUX_DEBUG")
      .then((count) => {
        if (cancelled) return;
        setStoreHasDebugActivity(threadId, count > 0);
        setStoreDebugActivityResolved(threadId, true);
      })
      .catch((err) => {
        console.warn("[agent-chat] debug-marker grep failed:", err);
        if (cancelled) return;
        setStoreHasDebugActivity(threadId, false);
        setStoreDebugActivityResolved(threadId, true);
      });
    return () => {
      cancelled = true;
    };
  }, [
    threadId,
    workspaceProjectRoot,
    setStoreHasDebugActivity,
    setStoreDebugActivityResolved,
  ]);

  const handleEvent = useCallback((payload: AgentChatEventPayload) => {
    if (
      payload.event.type === "runtime_warning" &&
      payload.event.message.startsWith(SERVICE_TIER_FALLBACK_PREFIX)
    ) {
      void useProviderCapabilities.getState().refresh("codex");
    }
    if (payload.event.type === "session_state_changed" && payload.event.status.status === "error") {
      const message = payload.event.status.message;
      if (message.startsWith(LOCAL_IMPORT_RESUME_ERROR)) {
        setImportResumeFailure({ threadId: payload.thread_id, message: message.slice(LOCAL_IMPORT_RESUME_ERROR.length) });
      }
    }
    enqueueAgentChatEvent(
      payload.thread_id,
      withRetainedImages(payload),
      payload.persisted_id ?? null,
    );
  }, []);
  useAgentChatEvents(threadId, handleEvent);
  const reconnectEpoch = useRemoteReconnectEpoch();
  useEffect(() => {
    if (!threadId) return;
    return () => flushAgentChatEvents(threadId);
  }, [threadId]);

  useEffect(() => {
    if (!threadId) return;
    return registerMountedThread(threadId);
  }, [threadId]);

  const [hydratedThreadId, setHydratedThreadId] = useState<string | null>(null);
  const hydrating =
    threadId != null &&
    hydratedThreadId !== threadId &&
    startupThreadRef.current !== threadId;
  const views = useConversationViews(draft.length > 0 || transcriptMessages.length > 0);
  useEffect(() => {
    if (!threadId) return;
    let cancelled = false;
    void hydrateThreadByCursor(threadId, provider, () => cancelled).finally(() => {
      if (!cancelled) {
        setHydratedThreadId(threadId);
        setHydrationPass((pass) => pass + 1);
      }
      if (!cancelled && !useAgentChatStore.getState().threads[threadId]?.messages.length) {
        markPaneReady("agent-chat", {
          target: paneWorkspaceId ?? undefined,
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [threadId, paneWorkspaceId, reconnectEpoch]);

  const startAttempted = useRef(false);
  const adoptPaneBinding = useCallback(
    (claim: { threadId: string; provider: AgentChatProviderKind | null }) => {
      ensureThread(claim.threadId);
      commitPendingSessionDraft(claim.threadId);
      setThreadId(claim.threadId);
      if (claim.provider !== null && claim.provider !== provider) {
        setProvider(claim.provider);
      }
      startAttempted.current = false;
    },
    [ensureThread, commitPendingSessionDraft, provider],
  );
  const recoveryAttempted = useRef(false);
  useEffect(() => {
    if (!conversationWritable) return;
    const startRecovery = (
      draft: NonNullable<typeof recoveryDraft>,
      startCwd: string,
      expectedThread: string | null,
    ) => {
      recoveryAttempted.current = true;
      startAttempted.current = true;
      setStarting(true);
      // OpenCode deliberately launches with a null permission mode;
      // feeding it Claude's bypass token would persist invalid
      // cross-provider configuration.
      const recoveryMode =
        provider === "opencode"
          ? null
          : (draft.permissionMode ?? providerDefaultPermissionMode);
      const startInput = {
        thread_id: draft.threadId,
        cwd: startCwd,
        model: draft.model,
        resume_cursor: null,
        permission_mode: recoveryMode,
        effort: draft.effort,
        context_window: draft.contextWindow,
        service_tier: draft.serviceTier ?? "default",
        additional_directories: [],
        env: null,
        ...(draft.importedHistoryThreadId && {
          extra: { imported_history_thread_id: draft.importedHistoryThreadId },
        }),
      };
      agentChatStartSession(pane.pane_id, provider, startInput, expectedThread)
        .then((id) => {
          void useProviderHealth.getState().noteProviderSuccess(provider);
          ensureThread(id);
          commitPendingSessionDraft(id);
          setThreadId(id);
          if (draft.model !== null) {
            setStoreModel(id, draft.model);
          } else {
            setStoreModel(id, defaultModelForProvider(provider));
          }
          if (recoveryMode !== null) {
            setStorePermissionMode(id, recoveryMode);
          }
          setStoreEffort(id, draft.effort);
          setStoreContextWindow(id, draft.contextWindow);
          setStoreServiceTier(id, draft.serviceTier ?? "default");
          setSessionLaunchMode(id, recoveryMode);
          markDraftPromoted(draft.draftId, {
            workspaceId: draft.workspaceId,
            paneId: draft.paneId,
            threadId: id,
          });
          const draftIdToClear = draft.draftId;
          setTimeout(() => clearDraft(draftIdToClear), 5000);
        })
        .catch((err) => {
          const claim = parsePaneAlreadyBound(err);
          if (claim) {
            adoptPaneBinding(claim);
            return;
          }
          toast.error(
            `Failed to recover chat session: ${formatProviderError(err)}`,
          );
          void useProviderHealth.getState().refresh(provider, { force: true });
        })
        .finally(() => setStarting(false));
    };

    if (threadId) {
      ensureThread(threadId);
      commitPendingSessionDraft(threadId);
      if (
        providerRuntimeIntent &&
        recoveryDraft &&
        recoveryDraft.threadId === threadId &&
        !recoveryAttempted.current &&
        !starting &&
        cwd
      ) {
        startRecovery(recoveryDraft, cwd, threadId);
      }
      return;
    }
    if (promotedDraftThreadId) {
      ensureThread(promotedDraftThreadId);
      commitPendingSessionDraft(promotedDraftThreadId);
      setThreadId(promotedDraftThreadId);
      return;
    }
    if (!providerRuntimeIntent) return;
    if (recoveryDraft && !recoveryAttempted.current) {
      if (starting) return;
      if (!cwd) return;
      startRecovery(recoveryDraft, cwd, null);
      return;
    }
    if (starting || startAttempted.current) return;
    if (!cwd) return;
    if (provider === "acp" && !pendingAcpAgentId) return;
    startAttempted.current = true;
    setStarting(true);
    const localThreadId = provider === "acp" ? pendingAcpThreadId : `chat-${pane.pane_id}-${Date.now()}`;
    startupThreadRef.current = localThreadId;
    // For a brand-new thread with no slice yet, use this provider's
    // native default. OpenCode deliberately launches with a null
    // permission mode; feeding it Claude's bypass token would persist
    // invalid cross-provider configuration.
    // Only a new session inherits the user's model and effort. A restored
    // binding, provider switch or recovered draft owns its own selection.
    const saved = isAutomaticNewChatProvider() ? null : resolveNewChatModelDefaults();
    const defaults = saved?.provider === provider ? saved : null;
    const defaultModel = defaults?.model ?? defaultModelForProvider(provider);
    const startMode = providerDefaultPermissionMode;
    const startInput = {
      thread_id: localThreadId,
      cwd,
      model: provider === "acp" ? pendingAcpModel : defaults?.model ?? null,
      effort: defaults?.effort ?? null,
      resume_cursor: null,
      permission_mode: startMode,
      service_tier: "default",
      additional_directories: [],
      env: null,
    };
    agentChatStartSession(pane.pane_id, provider, startInput)
      .then((id) => {
        void useProviderHealth.getState().noteProviderSuccess(provider);
        ensureThread(id);
        startupThreadRef.current = id;
        commitPendingSessionDraft(id);
        setThreadId(id);
        setStoreModel(id, defaultModel);
        if (defaults?.effort) setStoreEffort(id, defaults.effort);
        if (startMode !== null) {
          setStorePermissionMode(id, startMode);
        }
        setSessionLaunchMode(id, startMode);
      })
      .catch((err) => {
        const claim = parsePaneAlreadyBound(err);
        if (claim) {
          adoptPaneBinding(claim);
          return;
        }
        toast.error(
          `Failed to start chat session: ${formatProviderError(err)}`,
        );
        void useProviderHealth.getState().refresh(provider, { force: true });
        startAttempted.current = false;
      })
      .finally(() => setStarting(false));
  }, [
    conversationWritable,
    threadId,
    promotedDraftThreadId,
    recoveryDraft,
    pendingAcpAgentId, pendingAcpThreadId, pendingAcpModel,
    starting,
    pane.pane_id,
    provider,
    providerRuntimeIntent,
    cwd,
    ensureThread,
    commitPendingSessionDraft,
    setStoreModel,
    setStorePermissionMode,
    setStoreEffort,
    setStoreContextWindow,
    setStoreServiceTier,
    setSessionLaunchMode,
    providerDefaultPermissionMode,
    markDraftPromoted,
    clearDraft,
    adoptPaneBinding,
  ]);

  const queueEditor = useQueuedTurnEditor({ threadId, provider });
  const handleSubmit = useCallback(
    (textOverride?: string, options?: { continueRun?: boolean }) => {
    if (!conversationWritable || sendInFlightRef.current) return;
    if (!threadId) return;
    const isContinue = options?.continueRun === true;
      if (queueEditor.editingId && !isContinue && typeof textOverride !== "string") {
        void queueEditor.save(draft);
        return;
      }
      const originalDraft = (typeof textOverride === "string" ? textOverride : draft).trim();
      const delivery = parseMessageDelivery(originalDraft);
      const rawText = delivery.text;
      if (!rawText) return;
      if (
        !isContinue
        && parseBtwCommand(rawText)
        && (useAgentChatStore.getState().threads[threadId]?.stagedAttachments.length ?? 0) > 0
      ) {
        toast.error("Side chats can't take attachments yet", {
          description: "Remove the attachments or send this as a normal message.",
        });
        return;
      }
      const side = isContinue || importedConversation
        ? null
        : askSideQuestion({ text: rawText, threadId, provider, workspaceId: paneWorkspaceId });
      if (side) {
        if (side === "started") setInputDraft(threadId, "");
        return;
      }
      const workflowCommand = isContinue || importedConversation ? null : parseWorkflowCommand(rawText);
      if (workflowCommand) {
        if (!workflowCommand.goal) {
          toast.error("Add a goal after /workflow", { description: "For example: /workflow review the auth module for security issues" });
          return;
        }
        if (!paneWorkspaceId || !workflowsAvailable) {
          toast.error("Workflows need a local workspace", { description: "Open this chat in a project on this machine to run a workflow." });
          return;
        }
        const staged = useAgentChatStore.getState().threads[threadId]?.stagedAttachments ?? [];
        if (staged.some((attachment) => attachment.kind === "image")) {
          toast.error("Workflows can't use images yet", { description: "Remove the image, or send it as a normal message." });
          return;
        }
      }
      if (delivery.delivery === "steer" && useAgentChatStore.getState().threads[threadId]?.streaming && !capabilities?.supports_steering) {
        toast.error(STEERING_UNAVAILABLE);
        return;
      }
    const preSendInterrupted =
      useAgentChatStore.getState().threads[threadId]?.interrupted ?? false;
    const composerDraft = draft;
    const plan = planSubmit({ rawText, provider, effort });
    sendInFlightRef.current = true;
    localSendFocusRef.current = true;
    setIsSending(true);
    void (async () => {
      try {
        const preStale = isContinue
          ? undefined
          : useAgentChatStore.getState().threads[threadId];
        const staleList = (preStale?.stagedAttachments ?? []).filter((a) => {
          if (a.kind === "session") return true;
          if (a.metadata.isLoading) return false;
          if (a.kind !== "issue" && a.kind !== "pr") return false;
          const fetchedAt = a.metadata.fetchedAt ?? 0;
          return Date.now() - fetchedAt > STALE_ATTACHMENT_THRESHOLD_MS;
        });
        if (staleList.length > 0) {
          const repoPath = cwd ?? "";
          await Promise.all(
            staleList.map(async (att) => {
              try {
                if (att.kind === "session") {
                  if (!paneWorkspaceId) return;
                  const context = await agentChatGetSessionContext(
                    paneWorkspaceId,
                    att.ref,
                    utilitySelectionFromStores(),
                  );
                  updateStagedAttachment(threadId, att.id, {
                    resolvedContent: context.content,
                    metadata: metadataFromSessionContext(context, att.metadata),
                  });
                } else if (att.kind === "issue") {
                  const num = Number.parseInt(att.ref.replace(/^#/, ""), 10);
                  if (!Number.isFinite(num)) return;
                  const detail = await getGithubIssueByPath(repoPath, num);
                  updateStagedAttachment(threadId, att.id, {
                    resolvedContent: buildIssueResolvedContent(detail),
                    metadata: {
                      ...att.metadata,
                      label: `#${detail.number} ${detail.title}`,
                      state: (detail.state.toLowerCase() === "closed"
                        ? "closed"
                        : "open") as "open" | "closed",
                      fetchedAt: Date.now(),
                    },
                  });
                } else {
                  const num = Number.parseInt(att.ref.replace(/^!/, ""), 10);
                  if (!Number.isFinite(num)) return;
                  const fullDiff = att.metadata.expandFullDiff === true;
                  const [detail, diff] = await Promise.all([
                    getGithubPrByPath(repoPath, num),
                    getGithubPrDiffByPath(repoPath, num, fullDiff),
                  ]);
                  const detailUpper = detail.state.toUpperCase();
                  const resolvedState: "open" | "closed" | "merged" | "draft" =
                    detailUpper === "MERGED"
                      ? "merged"
                      : detailUpper === "CLOSED"
                        ? "closed"
                        : detail.is_draft
                          ? "draft"
                          : "open";
                  updateStagedAttachment(threadId, att.id, {
                    resolvedContent: buildPrResolvedContent(detail, diff, {
                      fullDiff,
                    }),
                    metadata: {
                      ...att.metadata,
                      label: `#${detail.number} ${detail.title}`,
                      state: resolvedState,
                      fetchedAt: Date.now(),
                    },
                  });
                }
              } catch (err) {
                console.warn(
                  `[agent-chat] stale re-fetch failed for ${att.ref}`,
                  err,
                );
                // GitHub chips fail open (see above), but a conversation
                // handoff fails closed exactly like the draft surface: the
                // read only fails when the source conversation is gone or out
                // of this workspace's scope, so shipping the previously
                // resolved transcript would hand the agent a stale — possibly
                // cross-workspace — history. Clearing the content trips the
                // unresolved-handoff guard below with an actionable toast.
                if (att.kind === "session") {
                  updateStagedAttachment(threadId, att.id, {
                    resolvedContent: "",
                    metadata: {
                      ...att.metadata,
                      isLoading: false,
                      error: String(err),
                    },
                  });
                }
              }
            }),
          );
        }
      } catch (err) {
        console.warn("[agent-chat] stale re-fetch outer failure", err);
      }
      const skillSelection = resolveSkillSelection(
        rawText,
        skillsForProvider(skillsRegistry, provider),
        selectProviderCommands(provider, cwd, threadId)(useProviderCommandsStore.getState()).commands,
      );
      const liveSlice = useAgentChatStore.getState().threads[threadId];
      const liveAttachments = isContinue
        ? []
        : (liveSlice?.stagedAttachments ?? []);
      const activeLiveAttachments = activeAttachments(rawText, liveAttachments);
      const unavailableSession = activeLiveAttachments.find(
        (attachment) =>
          attachment.kind === "session" && !attachment.resolvedContent?.trim(),
      );
      if (unavailableSession) {
        toast.error("Conversation handoff could not be loaded", {
          description: `Remove ${unavailableSession.metadata.label} or try again.`,
        });
        sendInFlightRef.current = false;
        setIsSending(false);
        return;
      }
      const attachmentBlock = buildAttachmentBlock(activeLiveAttachments);
      if (workflowCommand && paneWorkspaceId) {
        const problem = workflowAttachmentProblem(activeLiveAttachments);
        if (problem) {
          toast.error(problem.title, { description: problem.description });
          sendInFlightRef.current = false;
          setIsSending(false);
          return;
        }
        try {
          await launchChatWorkflow({
            workspaceId: paneWorkspaceId,
            threadId,
            goal: workflowCommand.goal,
            context: attachmentBlock,
            provider,
            model,
            anchorEventId: latestTranscriptEventId(useAgentChatStore.getState().threads[threadId]?.messages ?? []),
          });
          setInputDraft(threadId, "");
          for (const attachment of liveAttachments) {
            useAgentChatStore.getState().removeStagedAttachment(threadId, attachment.id);
          }
        } catch (error) {
          toast.failure("Couldn't start the workflow", error);
        } finally {
          sendInFlightRef.current = false;
          setIsSending(false);
        }
        return;
      }
      const imageDisplaySources = buildImageDisplaySources(liveAttachments);
      const sdkText = applyAllPrefixes(
        skillSelection.text,
        mode,
        provider === "acp" ? null : effort,
        null,
        attachmentBlock,
        selectProviderCommands(provider, cwd, threadId)(useProviderCommandsStore.getState()).commands,
      );
      const clientNonce = randomUUID();
        appendUserMessage(
          threadId,
          plan.text,
          clientNonce,
          imageDisplaySources,
        );
      requestSendAnchor(clientNonce);
      if (isContinue) {
        setInputDraft(threadId, composerDraft);
      }
      const imageIds = imageAttachmentIds(liveAttachments);
      if (imageIds.length > 0) await awaitImageStaging(imageIds);
      const freshAttachments = isContinue
        ? []
          : (useAgentChatStore.getState().threads[threadId]
              ?.stagedAttachments ?? []);
      const unstaged = unstagedImageAttachments(freshAttachments);
      if (unstaged.length > 0) {
        removeUserMessageByNonce(threadId, clientNonce, preSendInterrupted);
        clearSendAnchor(clientNonce);
        setInputDraft(
          threadId,
          draftAfterFailedSend(
            originalDraft,
            useAgentChatStore.getState().threads[threadId]?.inputDraft ?? "",
          ),
        );
        toast.error(
          "An attached image failed to upload — remove it and try again.",
        );
        sendInFlightRef.current = false;
        setIsSending(false);
        return;
      }
      const imageRefs = buildImageRefs(freshAttachments);
      const input = {
        thread_id: threadId,
        delivery: deliveryForTurn(delivery, mode),
        text: sdkText,
        display_text: rawText,
        skill_ids: skillSelection.skillIds,
        skill_text: skillSelection.text,
        include_plugins: useSkillsStore.getState().includePlugins,
        images: imageRefs,
        model_override: null,
        effort_override: plan.effortOverride,
        permission_mode_override: turnPermissionOverride(
          provider,
          mode,
          permissionMode,
        ),
        client_nonce: clientNonce,
      };
      try {
        setImportResumeFailure(null);
        const result = await agentChatSendTurn(provider, input);
        if (!isContinue) {
          for (const attachment of freshAttachments) {
            useAgentChatStore.getState().removeStagedAttachment(threadId, attachment.id);
          }
        }
        if (result?.queued_id) {
          sendInFlightRef.current = false;
          setIsSending(false);
          clearSendAnchor(clientNonce);
        }
        const explicitlySteered = result.steered && delivery.delivery === "steer";
        if (explicitlySteered) {
          toast.success("Guidance accepted", { description: "The agent will use it at its next safe opportunity." });
        }
        void useProviderHealth.getState().noteProviderSuccess(provider);
      } catch (err) {
        removeUserMessageByNonce(threadId, clientNonce, preSendInterrupted);
        clearSendAnchor(clientNonce);
        if (!isContinue) {
          setInputDraft(
            threadId,
            draftAfterFailedSend(
              originalDraft,
              useAgentChatStore.getState().threads[threadId]?.inputDraft ?? "",
            ),
          );
        }
        const reason = formatProviderError(err);
        const resumeErrorAt = importedConversation ? reason.indexOf(LOCAL_IMPORT_RESUME_ERROR) : -1;
        if (resumeErrorAt >= 0) {
          setImportResumeFailure({ threadId, message: reason.slice(resumeErrorAt + LOCAL_IMPORT_RESUME_ERROR.length) });
        } else {
          toast.error(`Failed to send turn: ${reason}`);
        }
        // A failed send may mean the provider runtime itself is broken —
        // re-probe (bypassing the TTL) so the status banner explains it.
        void useProviderHealth.getState().refresh(provider, { force: true });
        sendInFlightRef.current = false;
        setIsSending(false);
      } finally {
        sendInFlightRef.current = false;
        setIsSending(false);
      }
    })();
    },
    [
    conversationWritable,
    importedConversation,
    threadId,
    draft,
    provider,
    effort,
    mode,
    permissionMode,
    cwd,
    skillsRegistry,
    capabilities,
    appendUserMessage,
    removeUserMessageByNonce,
    setInputDraft,
    clearStagedAttachments,
    updateStagedAttachment,
    requestSendAnchor,
    clearSendAnchor,
    paneWorkspaceId,
    model,
    workflowsAvailable,
    queueEditor,
  ],
  );

  const handleContinueRun = useCallback(() => {
    handleSubmit("Continue", { continueRun: true });
  }, [handleSubmit]);

  const handleAttachFile = useCallback(
    (match: FileMatch) => {
      if (!threadId) return;
      const liveSlice = useAgentChatStore.getState().threads[threadId];
      if ((liveSlice?.stagedAttachments.length ?? 0) >= ATTACHMENT_HARD_LIMIT) {
        toast.error("Attachment limit reached", {
          description: `Remove some attachments before adding more (max ${ATTACHMENT_HARD_LIMIT}).`,
        });
        return;
      }
      const id = randomUUID();
      const filename = basename(match.path);
      addStagedAttachment(threadId, {
        id,
        kind: "file",
        ref: match.absolute_path,
        metadata: {
          label: filename,
          isLoading: true,
        },
      });
      void (async () => {
        try {
          const info = await readFileForAttachment(match.absolute_path, cwd);
          updateStagedAttachment(threadId, id, {
            resolvedContent: buildFileResolvedContent(info),
            metadata: {
              label: filename,
              lineCount: info.lineCount,
              lineCountLowerBound: info.lineCountLowerBound,
              bytes: info.bytes,
              isTruncated: info.truncated,
              isLoading: false,
              fetchedAt: Date.now(),
            },
          });
        } catch (err) {
          updateStagedAttachment(threadId, id, {
            metadata: {
              label: filename,
              isLoading: false,
              error: String(err),
            },
          });
        }
      })();
    },
    [threadId, cwd, addStagedAttachment, updateStagedAttachment],
  );

  const handleAttachFolder = useCallback(
    (match: FolderMatch) => {
      if (!threadId) return;
      const liveSlice = useAgentChatStore.getState().threads[threadId];
      if ((liveSlice?.stagedAttachments.length ?? 0) >= ATTACHMENT_HARD_LIMIT) {
        toast.error("Attachment limit reached", {
          description: `Remove some attachments before adding more (max ${ATTACHMENT_HARD_LIMIT}).`,
        });
        return;
      }
      const id = randomUUID();
      const folderName = basename(match.path);
      addStagedAttachment(threadId, {
        id,
        kind: "folder",
        ref: match.absolute_path,
        metadata: { label: folderName, isLoading: true },
      });
      void (async () => {
        try {
          const info = await readFolderForAttachment(
            match.absolute_path,
            cwd,
            2,
          );
          updateStagedAttachment(threadId, id, {
            resolvedContent: buildFolderResolvedContent(info),
            metadata: {
              label: folderName,
              isLoading: false,
              fetchedAt: Date.now(),
            },
          });
        } catch (err) {
          updateStagedAttachment(threadId, id, {
            metadata: {
              label: folderName,
              isLoading: false,
              error: String(err),
            },
          });
        }
      })();
    },
    [threadId, cwd, addStagedAttachment, updateStagedAttachment],
  );

  const handleAttachIssue = useCallback(
    (summary: GitHubIssue) => {
      if (!threadId) return;
      const liveSlice = useAgentChatStore.getState().threads[threadId];
      if ((liveSlice?.stagedAttachments.length ?? 0) >= ATTACHMENT_HARD_LIMIT) {
        toast.error("Attachment limit reached", {
          description: `Remove some attachments before adding more (max ${ATTACHMENT_HARD_LIMIT}).`,
        });
        return;
      }
      const id = randomUUID();
      const initialState = (
        summary.state.toLowerCase() === "closed" ? "closed" : "open"
      ) as "open" | "closed";
      addStagedAttachment(threadId, {
        id,
        kind: "issue",
        ref: `#${summary.number}`,
        metadata: {
          label: `#${summary.number} ${summary.title}`,
          state: initialState,
          isLoading: true,
        },
      });
      void (async () => {
        try {
          const repoPath = cwd ?? "";
          const detail = await getGithubIssueByPath(repoPath, summary.number);
          updateStagedAttachment(threadId, id, {
            resolvedContent: buildIssueResolvedContent(detail),
            metadata: {
              label: `#${detail.number} ${detail.title}`,
              state: (detail.state.toLowerCase() === "closed"
                ? "closed"
                : "open") as "open" | "closed",
              fetchedAt: Date.now(),
              isLoading: false,
            },
          });
        } catch (err) {
          updateStagedAttachment(threadId, id, {
            metadata: {
              label: `#${summary.number} ${summary.title}`,
              state: initialState,
              isLoading: false,
              error: String(err),
            },
          });
        }
      })();
    },
    [threadId, cwd, addStagedAttachment, updateStagedAttachment],
  );

  const handleAttachPr = useCallback(
    (summary: PullRequestInfo) => {
      if (!threadId) return;
      const liveSlice = useAgentChatStore.getState().threads[threadId];
      if ((liveSlice?.stagedAttachments.length ?? 0) >= ATTACHMENT_HARD_LIMIT) {
        toast.error("Attachment limit reached", {
          description: `Remove some attachments before adding more (max ${ATTACHMENT_HARD_LIMIT}).`,
        });
        return;
      }
      const id = randomUUID();
      const upper = summary.state.toUpperCase();
      const initialState: "open" | "closed" | "merged" | "draft" =
        upper === "MERGED"
          ? "merged"
          : upper === "CLOSED"
            ? "closed"
            : summary.is_draft
              ? "draft"
              : "open";
      addStagedAttachment(threadId, {
        id,
        kind: "pr",
        ref: `!${summary.number}`,
        metadata: {
          label: `#${summary.number} ${summary.title}`,
          state: initialState,
          isLoading: true,
        },
      });
      void (async () => {
        try {
          const repoPath = cwd ?? "";
          const [detail, diff] = await Promise.all([
            getGithubPrByPath(repoPath, summary.number),
            getGithubPrDiffByPath(repoPath, summary.number, false),
          ]);
          const detailUpper = detail.state.toUpperCase();
          const resolvedState: "open" | "closed" | "merged" | "draft" =
            detailUpper === "MERGED"
              ? "merged"
              : detailUpper === "CLOSED"
                ? "closed"
                : detail.is_draft
                  ? "draft"
                  : "open";
          updateStagedAttachment(threadId, id, {
            resolvedContent: buildPrResolvedContent(detail, diff),
            metadata: {
              label: `#${detail.number} ${detail.title}`,
              state: resolvedState,
              fetchedAt: Date.now(),
              isLoading: false,
            },
          });
        } catch (err) {
          updateStagedAttachment(threadId, id, {
            metadata: {
              label: `#${summary.number} ${summary.title}`,
              state: initialState,
              isLoading: false,
              error: String(err),
            },
          });
        }
      })();
    },
    [threadId, cwd, addStagedAttachment, updateStagedAttachment],
  );

  const handleAttachSession = useAttachSessionHandoff(
    threadId,
    paneWorkspaceId,
  );

  const handleToggleExpandPr = useCallback(
    (attachmentId: string) => {
      if (!threadId) return;
      const liveSlice = useAgentChatStore.getState().threads[threadId];
      const att = liveSlice?.stagedAttachments.find(
        (a) => a.id === attachmentId,
      );
      if (!att || att.kind !== "pr") return;
      const num = Number.parseInt(att.ref.replace(/^!/, ""), 10);
      if (!Number.isFinite(num)) return;
      const currentLabel = att.metadata.label;
      const currentState = att.metadata.state;
      const newExpand = !att.metadata.expandFullDiff;
      updateStagedAttachment(threadId, attachmentId, {
        metadata: {
          ...att.metadata,
          expandFullDiff: newExpand,
          isLoading: true,
        },
      });
      void (async () => {
        try {
          const repoPath = cwd ?? "";
          const [detail, diff] = await Promise.all([
            getGithubPrByPath(repoPath, num),
            getGithubPrDiffByPath(repoPath, num, newExpand),
          ]);
          const detailUpper = detail.state.toUpperCase();
          const resolvedState: "open" | "closed" | "merged" | "draft" =
            detailUpper === "MERGED"
              ? "merged"
              : detailUpper === "CLOSED"
                ? "closed"
                : detail.is_draft
                  ? "draft"
                  : "open";
          updateStagedAttachment(threadId, attachmentId, {
            resolvedContent: buildPrResolvedContent(detail, diff, {
              fullDiff: newExpand,
            }),
            metadata: {
              label: `#${detail.number} ${detail.title}`,
              state: resolvedState,
              expandFullDiff: newExpand,
              fetchedAt: Date.now(),
              isLoading: false,
            },
          });
        } catch (err) {
          updateStagedAttachment(threadId, attachmentId, {
            metadata: {
              label: currentLabel,
              state: currentState,
              expandFullDiff: newExpand,
              isLoading: false,
              error: String(err),
            },
          });
        }
      })();
    },
    [threadId, cwd, updateStagedAttachment],
  );

  const handleAttachImage = useCallback(
    async (file: File) => {
      if (!threadId) return;
      const liveSlice = useAgentChatStore.getState().threads[threadId];
      if ((liveSlice?.stagedAttachments.length ?? 0) >= ATTACHMENT_HARD_LIMIT) {
        toast.error("Attachment limit reached", {
          description: `Remove some attachments before adding more (max ${ATTACHMENT_HARD_LIMIT}).`,
        });
        return;
      }
      const allowed = ["image/png", "image/jpeg", "image/webp", "image/gif"];
      if (!allowed.includes(file.type)) {
        toast.error("Image type not supported", {
          description: `${file.type || "unknown type"} — supported: png, jpeg, webp, gif`,
        });
        return;
      }
      let resolvedBuffer: ArrayBuffer | null = null;
      if (file.type === "image/gif") {
        try {
          resolvedBuffer = await file.arrayBuffer();
          if (detectAnimatedGif(resolvedBuffer)) {
            toast.error("Animated GIFs not supported", {
              description: "Save as PNG or JPEG instead.",
            });
            return;
          }
        } catch (err) {
          toast.error("Failed to read image", { description: String(err) });
          return;
        }
      }
      const id = randomUUID();
      const label = file.name || `pasted-image-${Date.now()}.png`;
      addStagedAttachment(threadId, {
        id,
        kind: "image",
        ref: `image:${id}`,
        metadata: {
          label,
          bytes: file.size,
          isLoading: true,
        },
      });
      try {
        const buffer = resolvedBuffer ?? (await file.arrayBuffer());
        const bytes = new Uint8Array(buffer);
        updateStagedAttachment(threadId, id, {
          resolvedImage: { mime: file.type, bytes },
          metadata: {
            label,
            bytes: file.size,
            isLoading: false,
            fetchedAt: Date.now(),
          },
        });
        beginImageStaging(threadId, id, bytes, file.type);
      } catch (err) {
        updateStagedAttachment(threadId, id, {
          metadata: {
            label,
            bytes: file.size,
            isLoading: false,
            error: String(err),
          },
        });
      }
    },
    [threadId, addStagedAttachment, updateStagedAttachment],
  );

  const handleConfirmTurnRevert = useCallback(async (restoreFiles: boolean) => {
    if (!threadId || !revertTarget || revertingTurnIndex !== null) return;
    const target = revertTarget;
    setRevertingTurnIndex(target.turn_index);
    try {
      const revertedMessage = findRevertedUserMessage(
        useAgentChatStore.getState().threads[threadId]?.messages ?? [],
        target.client_nonce,
      );
      const prompt = revertedMessage
        ? await captureRevertedPrompt(revertedMessage)
        : null;
      await agentChatRevertTurnCheckpoint(threadId, target.turn_index, restoreFiles);
      try {
        await refreshAfterTurnRevert({
          thread_id: threadId,
          turn_index: target.turn_index,
          transcript_cutoff_id: target.transcript_cutoff_id,
          remaining_checkpoints: turnCheckpoints.filter(
            (checkpoint) => checkpoint.turn_index < target.turn_index,
          ),
        });
      } catch (error) {
        console.warn("[agent-chat] failed to refresh reverted transcript:", error);
      }
      setRevertTarget(null);
      if (prompt) {
        const current =
          useAgentChatStore.getState().threads[threadId]?.inputDraft ?? "";
        setInputDraft(threadId, mergeRevertedDraft(prompt.text, current));
        for (const image of prompt.images) void handleAttachImage(image);
        requestAnimationFrame(() => {
          const textarea = paneRootRef.current?.querySelector<HTMLTextAreaElement>(
            '[data-testid="composer-wrapper"] textarea',
          );
          if (!textarea) return;
          textarea.focus();
          const end = textarea.value.length;
          textarea.setSelectionRange(end, end);
        });
      }
      const restoredNote = prompt
        ? prompt.missingImages > 0
          ? `Prompt restored to the composer. ${prompt.missingImages} image${prompt.missingImages === 1 ? "" : "s"} could not be restored.`
          : "Prompt restored to the composer."
        : "Conversation rewound.";
      if (!restoreFiles) {
        toast.success("Turn reverted", { description: restoredNote });
        return;
      }
      const revertedThreadId = threadId;
      toast.undoable({
        message: "Turn reverted",
        description: restoredNote,
        undoLabel: "Restore files",
        durationMs: 15_000,
        onUndo: async () => {
          await agentChatUndoTurnRevert(revertedThreadId);
          toast.success("Files restored", {
            description:
              "The workspace is back to how it was before the revert. The conversation stays rewound.",
          });
        },
      });
    } catch (error) {
      toast.error("Could not revert turn", { description: String(error) });
    } finally {
      setRevertingTurnIndex(null);
    }
  }, [
    handleAttachImage,
    refreshAfterTurnRevert,
    revertTarget,
    revertingTurnIndex,
    setInputDraft,
    threadId,
    turnCheckpoints,
  ]);

  useEffect(() => {
    if (streaming || messages.length > 0) localSendFocusRef.current = false;
  }, [streaming, messages.length]);

  const handleStop = useCallback(() => {
    if (!threadId) return;
    if (restarting || restartInFlightRef.current) return;
    restartInFlightRef.current = true;
    setRestarting(true);
    void (async () => {
      try {
        const reachedLiveSession = await agentChatInterruptTurn(
          provider,
          threadId,
          null,
        );
        if (!reachedLiveSession) {
          useAgentChatStore.getState().applyEvent(threadId, {
            type: "session_state_changed",
            thread_id: threadId,
            status: { status: "ready" },
          });
        }
      } catch (err) {
        toast.error(`Failed to stop turn: ${err}`);
      } finally {
        restartInFlightRef.current = false;
        setRestarting(false);
        sendInFlightRef.current = false;
        setIsSending(false);
      }
    })();
  }, [
    threadId,
    provider,
    restarting,
  ]);

  const handleCancelQueued = useCallback(
    (queuedId: string) => {
      if (!threadId) return;
      const saved = useAgentChatStore.getState().threads[threadId]?.messages.some(
        (m) => m.kind === "user_message" && m.queued?.queuedId === queuedId && m.queued.saved,
      );
      (saved
        ? agentChatCancelSavedQueuedTurn(threadId, queuedId)
        : agentChatCancelQueuedTurn(provider, threadId, queuedId)
      ).catch((err) => {
        toast.error(`Failed to cancel queued message: ${err}`);
      });
    },
    [threadId, provider],
  );

  const handleSendQueuedNow = useCallback(
    (queuedId: string, delivery: "interrupt" | "steer" = "interrupt") => {
      if (!threadId) return;
      const queuedItem = useAgentChatStore
        .getState()
        .threads[threadId]?.messages.find(
          (m) => m.kind === "user_message" && m.queued?.queuedId === queuedId,
        );
      const anchoredNonce =
        queuedItem?.kind === "user_message"
          ? queuedItem.clientNonce
          : undefined;
      if (anchoredNonce) requestSendAnchor(anchoredNonce);
      agentChatSendQueuedTurnNow(provider, threadId, queuedId, delivery).catch((err) => {
        if (anchoredNonce) clearSendAnchor(anchoredNonce);
        toast.error(`Failed to send queued message: ${err}`);
      });
    },
    [threadId, provider, requestSendAnchor, clearSendAnchor],
  );

  const handleSteerQueued = useCallback((id: string) => handleSendQueuedNow(id, "steer"), [handleSendQueuedNow]);

  const handleRespond = useCallback(
    (
      requestId: string,
      decision: ApprovalDecision,
      propagateFailure = false,
    ) => {
      if (!threadId) return Promise.resolve();
      const tid = threadId;
      markRequestResponding(threadId, requestId, decision);
      return agentChatRespondToRequest(
        provider,
        threadId,
        requestId,
        decision,
      ).catch((err) => {
        markRequestPending(tid, requestId);
        toast.error(`Failed to send decision: ${err}`);
        if (propagateFailure) throw err;
      });
    },
    [threadId, provider, markRequestResponding, markRequestPending],
  );

  const restartSessionWith = useCallback(
    (updates: {
      permissionMode?: string;
      effort?: string | null;
      contextWindow?: string | null;
      model?: string | null;
      freshSession?: boolean;
      onFailure?: () => void;
    }) => {
      if (!threadId) {
        updates.onFailure?.();
        return;
      }
      const currentSlice = useAgentChatStore.getState().threads[threadId];
      if (!currentSlice) {
        updates.onFailure?.();
        return;
      }
      if (restartInFlightRef.current) {
        updates.onFailure?.();
        return;
      }
      restartInFlightRef.current = true;
      setRestarting(true);
      const resumeCursor = updates.freshSession
        ? null
        : currentSlice.resumeCursor;
      const nextMode =
        provider === "opencode"
          ? null
          : (updates.permissionMode ?? currentSlice.permissionMode);
      const nextEffort =
        updates.effort !== undefined ? updates.effort : currentSlice.effort;
      const nextContext =
        updates.contextWindow !== undefined
          ? updates.contextWindow
          : currentSlice.contextWindow;
      const nextModel =
        updates.model !== undefined ? updates.model : currentSlice.model;
      const nextServiceTier = currentSlice.serviceTier;
      void (async () => {
        try {
          await agentChatStopSession(provider, threadId);
        } catch (err) {
          console.warn("[agent-chat] stop_session during restart failed", err);
        }
        try {
          const newId = await agentChatStartSession(
            pane.pane_id,
            provider,
            {
              thread_id: threadId,
              cwd: cwd ?? "",
              model: nextModel,
              resume_cursor: resumeCursor,
              fresh_session: updates.freshSession ?? false,
              permission_mode: nextMode,
              effort: nextEffort,
              context_window: nextContext,
              service_tier: nextServiceTier,
              additional_directories: [],
              env: null,
            },
            threadId,
          );
          if (newId !== threadId) {
            throw new Error(
              `Provider restart changed durable thread id from ${threadId} to ${newId}`,
            );
          }
          setSessionLaunchMode(newId, nextMode);
          if (provider === "opencode") {
            setStoreMode(newId, "default");
            setStoreModePriorPermissionMode(newId, null);
          }
          void useProviderHealth.getState().noteProviderSuccess(provider);
        } catch (err) {
          updates.onFailure?.();
          toast.error(
            `Failed to restart session: ${formatProviderError(err)}`,
          );
          void useProviderHealth
            .getState()
            .refresh(provider, { force: true });
        } finally {
          restartInFlightRef.current = false;
          setRestarting(false);
        }
      })();
    },
    [
      threadId,
      provider,
      cwd,
      pane.pane_id,
      setSessionLaunchMode,
      setStoreMode,
      setStoreModePriorPermissionMode,
    ],
  );

  // Plan-accept: flip the live session to `default` permission mode
  // (Claude adapter wires `query.setPermissionMode` directly — no
  // session restart) and send a synthetic "Proceed with the plan."
  // turn so the model un-sticks from the deny + interrupt that
  // ExitPlanMode triggered. This deliberately bypasses
  // `handlePermissionModeChange`, which goes through
  // `restartSessionWith` because Claude's capability declares
  // per-session granularity. Research 1 confirmed the live setter
  // is safe.
  const handleAcceptPlan = useCallback(
    async (requestId: string) => {
      if (!threadId) return;
      if (provider === "grok") {
        await handleRespond(requestId, { decision: "allow" }, true);
        return;
      }
      if (provider === "cursor") {
        await handleRespond(requestId, { decision: "allow" }, true);
        const currentSlice = useAgentChatStore.getState().threads[threadId];
        if (!currentSlice) return;
        if (currentSlice.mode !== "plan" && currentSlice.permissionMode !== "plan") {
          return;
        }
        const compat = planCapabilityCompatReset({
          capabilities,
          currentPermissionMode: currentSlice.modePriorPermissionMode,
        });
        const restore =
          (compat.resetPermissionMode === undefined
            ? currentSlice.modePriorPermissionMode
            : compat.resetPermissionMode) ??
          providerDefaultPermissionMode ??
          DEFAULT_THREAD_PERMISSION_MODE;
        try {
          await agentChatSetPermissionMode(provider, threadId, restore);
        } catch (err) {
          toast.error(`Failed to leave plan mode: ${err}`);
          return;
        }
        setSessionLaunchMode(threadId, restore);
        setStoreMode(threadId, "default");
        setStoreModePriorPermissionMode(threadId, null);
        setStorePermissionMode(threadId, restore);
        return;
      }
      markRequestResolved(threadId, requestId, { decision: "allow" });
      try {
        await agentChatSetPermissionMode(provider, threadId, "default");
        setStorePermissionMode(threadId, "default");
        setSessionLaunchMode(threadId, "default");
        setStoreMode(threadId, "default");
        setStoreModePriorPermissionMode(threadId, null);
        await agentChatSendTurn(provider, {
          thread_id: threadId,
          text: "Proceed with the plan.",
          model_override: null,
          effort_override: null,
          permission_mode_override: null,
        });
      } catch (err) {
        toast.error(`Failed to accept plan: ${err}`);
      }
    },
    [
      threadId,
      provider,
      capabilities,
      providerDefaultPermissionMode,
      handleRespond,
      markRequestResolved,
      setStorePermissionMode,
      setSessionLaunchMode,
      setStoreMode,
      setStoreModePriorPermissionMode,
    ],
  );

  const handleRejectPlan = useCallback(
    async (requestId: string) => {
      if (!threadId) return;
      if (provider === "grok") {
        await handleRespond(
          requestId,
          { decision: "deny", message: "Please revise the plan." },
          true,
        );
        return;
      }
      if (provider === "cursor") {
        await handleRespond(
          requestId,
          { decision: "deny", message: "Please revise the plan." },
          true,
        );
        return;
      }
      markRequestResolved(threadId, requestId, {
        decision: "deny",
        message: "Please revise the plan.",
      });
      try {
        await agentChatSendTurn(provider, {
          thread_id: threadId,
          text: "Please revise the plan.",
          model_override: null,
          effort_override: null,
          permission_mode_override: null,
        });
      } catch (err) {
        toast.error(`Failed to reject plan: ${err}`);
      }
    },
    [threadId, provider, handleRespond, markRequestResolved],
  );

  const leavePlanPill = useCallback(async (): Promise<boolean> => {
    if (!threadId) return false;
    const currentSlice = useAgentChatStore.getState().threads[threadId];
    if (!currentSlice) return false;
    if (provider === "codex") {
      setStoreMode(threadId, "default");
      return true;
    }
    const restore =
      currentSlice.modePriorPermissionMode ??
      providerDefaultPermissionMode ??
      DEFAULT_THREAD_PERMISSION_MODE;
    if (provider === "opencode") {
      try {
        await agentChatSetPermissionMode(provider, threadId, restore);
      } catch (err) {
        toast.failure("Couldn't leave Plan mode", err);
        return false;
      }
      setSessionLaunchMode(threadId, restore);
      setStorePermissionMode(threadId, restore);
      setStoreMode(threadId, "default");
      setStoreModePriorPermissionMode(threadId, null);
      return true;
    }
    setStorePermissionMode(threadId, restore);
    restartSessionWith({ permissionMode: restore });
    setStoreMode(threadId, "default");
    setStoreModePriorPermissionMode(threadId, null);
    return true;
  }, [
    threadId,
    provider,
    providerDefaultPermissionMode,
    setSessionLaunchMode,
    setStorePermissionMode,
    setStoreMode,
    setStoreModePriorPermissionMode,
    restartSessionWith,
  ]);

  const activateMode = useCallback(
    async (newMode: ActivePillMode) => {
      if (!threadId) return;
      if (grokConfigurationBusy || restartInFlightRef.current) return;
      if (provider === "grok" && newMode === "plan") {
        toast.error("Plan mode is unavailable for this provider.");
        return;
      }
      const currentSlice = useAgentChatStore.getState().threads[threadId];
      if (!currentSlice || currentSlice.mode === newMode) return;
      if (currentSlice.mode === "plan" && !(await leavePlanPill())) return;
      if (newMode === "plan" && provider !== "codex") {
        const priorMode = currentSlice.permissionMode;
        try {
          await agentChatSetPermissionMode(provider, threadId, "plan");
        } catch (err) {
          toast.error(`Failed to activate Plan mode: ${err}`);
          return;
        }
        setStoreModePriorPermissionMode(threadId, priorMode);
        setStorePermissionMode(threadId, "plan");
        setSessionLaunchMode(threadId, "plan");
        setStoreMode(threadId, newMode);
        agentChatUpdateSessionConfig(threadId, {
          permission_mode: priorMode,
        }).catch((err) => {
          console.warn(
            "[agent-chat] failed to re-persist durable permission mode",
            err,
          );
        });
      } else {
        setStoreMode(threadId, newMode);
      }
    },
    [
      threadId,
      provider,
      grokConfigurationBusy,
      setStoreModePriorPermissionMode,
      setStorePermissionMode,
      setSessionLaunchMode,
      setStoreMode,
      leavePlanPill,
    ],
  );

  const triggerDebugCleanup = useCallback(async () => {
    if (!threadId) return;
    if (cleanupInFlightRef.current) return;
    cleanupInFlightRef.current = true;
    setCleanupInFlight(true);
    setStoreMode(threadId, "default");
    try {
      await agentChatSendTurn(provider, {
        thread_id: threadId,
        text: CLEANUP_PROMPT,
        model_override: null,
        effort_override: null,
        permission_mode_override: turnPermissionOverride(
          provider,
          "default",
          permissionMode,
        ),
      });
      setStoreHasDebugActivity(threadId, false);
    } catch (err) {
      toast.error(`Failed to start debug cleanup: ${err}`);
    } finally {
      cleanupInFlightRef.current = false;
      setCleanupInFlight(false);
    }
  }, [threadId, provider, permissionMode, setStoreMode, setStoreHasDebugActivity]);

  const confirmDebugExit = useCallback((): Promise<DebugExitChoice> => {
    return new Promise((resolve) => {
      setDebugExitDialog({
        resolve: (choice) => {
          setDebugExitDialog(null);
          resolve(choice);
        },
      });
    });
  }, []);

  const removeMode = useCallback(async () => {
    if (!threadId) return;
    if (grokConfigurationBusy || restartInFlightRef.current) return;
    const currentSlice = useAgentChatStore.getState().threads[threadId];
    if (!currentSlice) return;
    if (currentSlice.mode === "plan") {
      await leavePlanPill();
      return;
    }
    if (currentSlice.mode === "debug") {
      if (currentSlice.hasDebugActivity && currentSlice.debugActivityResolved) {
        const choice = await confirmDebugExit();
        if (choice === "cancel") return;
        if (choice === "cleanup") {
          await triggerDebugCleanup();
          return;
        }
      }
      setStoreMode(threadId, "default");
      return;
    }
    setStoreMode(threadId, "default");
    setStoreModePriorPermissionMode(threadId, null);
  }, [
    threadId,
    grokConfigurationBusy,
    setStoreMode,
    setStoreModePriorPermissionMode,
    leavePlanPill,
    confirmDebugExit,
    triggerDebugCleanup,
  ]);

  const modeChangeInFlightRef = useRef(false);
  const serializeModeChange = useCallback(
    async (change: () => Promise<void>) => {
      if (modeChangeInFlightRef.current) return;
      modeChangeInFlightRef.current = true;
      try {
        await change();
      } finally {
        modeChangeInFlightRef.current = false;
      }
    },
    [],
  );
  const handleModeActivate = useCallback(
    (newMode: ActivePillMode) =>
      serializeModeChange(() => activateMode(newMode)),
    [serializeModeChange, activateMode],
  );
  const handleModeRemove = useCallback(
    () => serializeModeChange(removeMode),
    [serializeModeChange, removeMode],
  );

  const persistSessionConfig = useCallback(
    (config: AgentChatSessionConfigUpdate) => {
      if (!threadId) return;
      agentChatUpdateSessionConfig(threadId, config).catch((err) => {
        console.warn("[agent-chat] persist session config failed:", err);
      });
    },
    [threadId],
  );

  const handleModelChange = useCallback(
    (next: string) => {
      if (!threadId) return;
      if (grokConfigurationBusy || restartInFlightRef.current) return;
      if (provider === "acp") {
        if (useCustomAcp.getState().busy[threadId]) return;
        void useCustomAcp.getState().setModel(threadId, next).then(catalog => setStoreModel(threadId, catalog.current_model)).catch(err => toast.error(`Failed to change custom agent model: ${formatProviderError(err)}`));
        return;
      }
      const previous = useAgentChatStore.getState().threads[threadId];
      if (!previous) return;
      const rollback = () => {
        if (useAgentChatStore.getState().threads[threadId]?.model !== next) {
          return;
        }
        setStoreModel(threadId, previous.model);
        setStoreEffort(threadId, previous.effort);
        setStoreContextWindow(threadId, previous.contextWindow);
        setStoreServiceTier(threadId, previous.serviceTier);
        persistSessionConfig({
          model: previous.model,
          effort: previous.effort,
          context_window: previous.contextWindow,
          service_tier: previous.serviceTier,
        });
      };
      setStoreModel(threadId, next);
      const nextModel = capabilities?.models.find((m) => m.id === next) ?? null;
      const plan = planModelChange({
        newModel: nextModel,
        currentEffort: effort,
        currentContextWindow: contextWindow,
        currentServiceTier: serviceTier,
      });
      const configPatch: AgentChatSessionConfigUpdate = { model: next };
      if (plan.resetEffort !== undefined) {
        setStoreEffort(threadId, plan.resetEffort);
        configPatch.effort = plan.resetEffort;
      }
      if (plan.resetContextWindow !== undefined) {
        setStoreContextWindow(threadId, plan.resetContextWindow);
        configPatch.context_window = plan.resetContextWindow;
      }
      if (plan.resetServiceTier !== undefined) {
        setStoreServiceTier(threadId, plan.resetServiceTier);
        configPatch.service_tier = plan.resetServiceTier;
      }
      persistSessionConfig(configPatch);
      agentChatSetModel(provider, threadId, next).catch((err) => {
        if (provider === "grok" && grokModelChangeRequiresRestart(err)) {
          if (useAgentChatStore.getState().threads[threadId]?.model !== next) {
            return;
          }
          restartSessionWith({
            model: next,
            freshSession: true,
            onFailure: rollback,
          });
          return;
        }
        rollback();
        toast.error(`Failed to set model: ${formatProviderError(err)}`);
      });
      // A compatibility reset rides the live session too: supported
      // providers apply the tier without a relaunch, so the
      // model swap above stays the only reason to touch the session.
      if (plan.resetServiceTier !== undefined) {
        agentChatSetServiceTier(provider, threadId, plan.resetServiceTier).catch(
          (err) => {
            toast.error(`Failed to set service tier: ${err}`);
          },
        );
      }
    },
    [
      threadId,
      provider,
      grokConfigurationBusy,
      capabilities,
      effort,
      contextWindow,
      serviceTier,
      setStoreModel,
      setStoreEffort,
      setStoreContextWindow,
      setStoreServiceTier,
      persistSessionConfig,
      restartSessionWith,
    ],
  );

  const handlePermissionModeChange = useCallback(
    (next: string) => {
      if (!threadId) return;
      if (grokConfigurationBusy || restartInFlightRef.current) return;
      const currentSlice = useAgentChatStore.getState().threads[threadId];
      if (!currentSlice) return;
      const plan = planPermissionModeChange({
        nextMode: next,
        capabilities,
      });
      if (!plan) return;
      setStorePermissionMode(threadId, plan.setPermissionMode);
      persistSessionConfig({ permission_mode: plan.setPermissionMode });
      if (currentSlice.sessionLaunchMode === plan.setPermissionMode) return;
      if (plan.restart) {
        restartSessionWith({ permissionMode: plan.setPermissionMode });
        return;
      }
      if (plan.applyLive) {
        agentChatSetPermissionMode(provider, threadId, plan.setPermissionMode)
          .then(() => setSessionLaunchMode(threadId, plan.setPermissionMode))
          .catch((err) => {
            toast.error(`Failed to set permission mode: ${err}`);
          });
      }
    },
    [
      threadId,
      provider,
      grokConfigurationBusy,
      capabilities,
      setStorePermissionMode,
      setSessionLaunchMode,
      restartSessionWith,
      persistSessionConfig,
    ],
  );

  const handleEffortChange = useCallback(
    (next: string) => {
      if (!threadId) return;
      if (grokConfigurationBusy || restartInFlightRef.current) return;
      const plan = planEffortChange({
        nextEffort: next,
        model: activeModel,
        currentDraft: draft,
        provider,
      });
      if (!plan) return;
      if (plan.updateDraft) {
        setInputDraft(threadId, plan.updateDraft.nextDraft);
      }
      if (plan.setEffort !== null) {
        setStoreEffort(threadId, plan.setEffort);
        persistSessionConfig({ effort: plan.setEffort });
      }
      if (plan.restart) {
        restartSessionWith({ effort: plan.setEffort });
      }
    },
    [
      threadId,
      activeModel,
      draft,
      provider,
      grokConfigurationBusy,
      setInputDraft,
      setStoreEffort,
      restartSessionWith,
      persistSessionConfig,
    ],
  );

  const handleContextWindowChange = useCallback(
    (next: string) => {
      if (!threadId) return;
      if (grokConfigurationBusy || restartInFlightRef.current) return;
      setStoreContextWindow(threadId, next);
      persistSessionConfig({ context_window: next });
      if (provider === "claude" || provider === "cursor") {
        restartSessionWith({ contextWindow: next });
      }
    },
    [
      threadId,
      provider,
      grokConfigurationBusy,
      setStoreContextWindow,
      restartSessionWith,
      persistSessionConfig,
    ],
  );

  const serviceTierChangesInFlightRef = useRef(new Set<string>());
  const handleServiceTierChange = useCallback(
    (next: string) => {
      if (!threadId || (next !== "default" && resolveServiceTier(activeModel, next) !== next)) return;
      if (grokConfigurationBusy || restartInFlightRef.current) return;
      if (serviceTierChangesInFlightRef.current.has(threadId)) return;
      const current = useAgentChatStore.getState().threads[threadId];
      if (!current || current.serviceTier === next) return;
      serviceTierChangesInFlightRef.current.add(threadId);
      agentChatSetServiceTier(provider, threadId, next)
        .then(() => setStoreServiceTier(threadId, next))
        .catch((err) => {
          const message = formatProviderError(err);
          toast.error(`Failed to set service tier: ${message}`);
          if (provider === "codex" && message.includes("service tier is unavailable")) {
            const capabilities = useProviderCapabilities.getState();
            void (native.accountId
              ? capabilities.refreshAccount("codex", native.accountId, true)
              : capabilities.refresh(provider));
          }
        })
        .finally(() => serviceTierChangesInFlightRef.current.delete(threadId));
    },
    [
      threadId,
      provider,
      activeModel,
      grokConfigurationBusy,
      setStoreServiceTier,
      native.accountId,
    ],
  );

  useEffect(() => {
    if (conversationWritable && activeModel && resolveServiceTier(activeModel, serviceTier) !== serviceTier) {
      handleServiceTierChange(resolveServiceTier(activeModel, serviceTier));
    }
  }, [conversationWritable, serviceTier, activeModel, handleServiceTierChange]);

  const grokReconcileAttemptsRef = useRef(new Set<string>());
  useEffect(() => {
    if (
      !conversationWritable ||
      provider !== "grok" ||
      grokConfigurationBusy ||
      restartInFlightRef.current ||
      !threadId ||
      !capabilities ||
      !model
    ) {
      return;
    }
    const advertisedModel = capabilities.models.find(
      (candidate) => candidate.id === model,
    );
    if (!advertisedModel) {
      const replacement = capabilities.models[0];
      if (replacement && replacement.id !== model) {
        const attemptKey = `${threadId}:${model}->${replacement.id}:${capabilities.models
          .map((candidate) => candidate.id)
          .join(",")}`;
        if (grokReconcileAttemptsRef.current.has(attemptKey)) return;
        grokReconcileAttemptsRef.current.add(attemptKey);
        handleModelChange(replacement.id);
      }
      return;
    }

    const compat = planModelChange({
      newModel: advertisedModel,
      currentEffort: effort,
      currentContextWindow: contextWindow,
      currentServiceTier: serviceTier,
    });
    const previousEffort = effort;
    const effortAttemptKey =
      compat.resetEffort !== undefined
        ? `${threadId}:${model}:effort:${previousEffort ?? "default"}->${compat.resetEffort ?? "default"}`
        : null;
    const shouldApplyEffort =
      effortAttemptKey !== null &&
      !grokReconcileAttemptsRef.current.has(effortAttemptKey);
    if (shouldApplyEffort) {
      grokReconcileAttemptsRef.current.add(effortAttemptKey);
    }
    const patch: AgentChatSessionConfigUpdate = {};
    if (compat.resetEffort !== undefined && shouldApplyEffort) {
      setStoreEffort(threadId, compat.resetEffort);
      patch.effort = compat.resetEffort;
    }
    if (compat.resetContextWindow !== undefined) {
      setStoreContextWindow(threadId, compat.resetContextWindow);
      patch.context_window = compat.resetContextWindow;
    }
    if (Object.keys(patch).length > 0) persistSessionConfig(patch);

    if (compat.resetEffort !== undefined && shouldApplyEffort) {
        agentChatSetModel("grok", threadId, model).catch((err) => {
          const current = useAgentChatStore.getState().threads[threadId];
          if (
            current?.model !== model ||
            current.effort !== compat.resetEffort
          ) {
            return;
          }
          setStoreEffort(threadId, previousEffort);
          persistSessionConfig({ effort: previousEffort });
          toast.error(
            `Failed to reconcile Grok reasoning effort: ${formatProviderError(err)}`,
          );
        });
    }
  }, [
    conversationWritable,
    provider,
    grokConfigurationBusy,
    threadId,
    capabilities,
    model,
    effort,
    contextWindow,
    serviceTier,
    handleModelChange,
    persistSessionConfig,
    setStoreEffort,
    setStoreContextWindow,
  ]);

  const handleProviderModelChange = useCallback(
    (nextProvider: AgentChatProviderKind, nextModel: string | null) => {
      if (grokConfigurationBusy || restartInFlightRef.current) return;
      if (provider === "acp" && nextProvider !== provider && threadId && useCustomAcp.getState().bindings[threadId]) {
        toast.error("This chat is bound to its custom agent. Create a new chat to change harnesses.");
        return;
      }
      if (nextProvider === provider) {
        if (provider === "acp" && !threadId) { setPendingAcpModel(nextModel); observeProviderRuntimeIntent(provider); return; }
        if (nextModel !== null) handleModelChange(nextModel);
        return;
      }
      if (!threadId || !cwd) return;

      const currentSlice = useAgentChatStore.getState().threads[threadId];
      if (!currentSlice) return;
      const defaults = capabilityDefaults(nextProvider, nextModel);
      const nextLaunchMode = defaults.permissionMode;
      const nextDisplayMode = nextLaunchMode ?? DEFAULT_THREAD_PERMISSION_MODE;
      const oldProvider = provider;
      const oldThreadId = threadId;
      const oldLaunchMode =
        oldProvider === "opencode"
          ? null
          : (currentSlice.sessionLaunchMode ?? currentSlice.permissionMode);
      restartInFlightRef.current = true;
      setRestarting(true);

      void (async () => {
        try {
          const startedThreadId = await agentChatSwitchProvider(
            pane.pane_id,
            { provider: oldProvider, utilitySelection: utilitySelectionFromStores() },
            nextProvider,
            {
              thread_id: oldThreadId,
              cwd,
              model: nextModel,
              resume_cursor: null,
              permission_mode: nextLaunchMode,
              effort: defaults.effort,
              context_window: defaults.contextWindow,
              service_tier: "default",
              additional_directories: [],
              env: null,
            },
          );

          if (startedThreadId !== oldThreadId) {
            migrateThreadId(oldThreadId, startedThreadId);
            setThreadId(startedThreadId);
          }
          const targetThreadId = startedThreadId;
          setProvider(nextProvider);
          setStoreModel(targetThreadId, nextModel);
          setStoreEffort(targetThreadId, defaults.effort);
          setStoreContextWindow(targetThreadId, defaults.contextWindow);
          setStorePermissionMode(targetThreadId, nextDisplayMode);
          setSessionLaunchMode(targetThreadId, nextLaunchMode);
          setStoreServiceTier(targetThreadId, "default");
          setStoreResumeCursor(targetThreadId, null);
          setStoreMode(targetThreadId, "default");
          setStoreModePriorPermissionMode(targetThreadId, null);
        } catch (switchError) {
          const refusal = switchRefusal(switchError);
          if (refusal !== null) {
            toast.error("Can't switch providers yet", { description: refusal });
            return;
          }
          if (oldProvider === "opencode") {
            setStoreMode(oldThreadId, "default");
            setStoreModePriorPermissionMode(oldThreadId, null);
          }
          try {
            await agentChatStartSession(
              pane.pane_id,
              oldProvider,
              {
                thread_id: oldThreadId,
                cwd,
                model: currentSlice.model,
                resume_cursor: currentSlice.resumeCursor,
                permission_mode: oldLaunchMode,
                effort: currentSlice.effort,
                context_window: currentSlice.contextWindow,
                service_tier: currentSlice.serviceTier ?? "default",
                additional_directories: [],
                env: null,
              },
              oldThreadId,
            );
          } catch (recoveryError) {
            console.error(
              "[agent-chat] failed to recover previous provider after switch error",
              recoveryError,
            );
          }
          toast.error(
            `Failed to switch provider: ${formatProviderError(switchError)}`,
          );
          void useProviderHealth
            .getState()
            .refresh(nextProvider, { force: true });
        } finally {
          restartInFlightRef.current = false;
          setRestarting(false);
        }
      })();
    },
    [
      provider,
      grokConfigurationBusy,
      threadId,
      cwd,
      pane.pane_id,
      handleModelChange,
      observeProviderRuntimeIntent,
      migrateThreadId,
      setStoreModel,
      setStoreEffort,
      setStoreContextWindow,
      setStorePermissionMode,
      setSessionLaunchMode,
      setStoreServiceTier,
      setStoreResumeCursor,
      setStoreMode,
      setStoreModePriorPermissionMode,
    ],
  );

  const sessionReady = threadId != null && !starting && !restarting;
  const sessionAwaitingIntent =
    threadId == null &&
    !starting &&
    (!providerRuntimeIntent || (provider === "acp" && !pendingAcpAgentId)) &&
    promotedDraftThreadId == null;

  const zone1Override = workspaceProjectRoot ? null : undefined;

  const contextRow =
    workspaceProjectRoot && messages.length === 0 && !hydrating ? (
      <ComposerContextRow
        projectRoot={workspaceProjectRoot}
        isHomeWorkspace={isHomeWorkspace}
        branch={paneWorkspaceBranch ?? null}
      />
    ) : undefined;

  // A workspace-bound pane sends into a workspace that already exists, so
  // nothing else titles it: without this it keeps the backend default
  // (its directory, or its branch for a worktree) forever.
  //
  // `autoNameWorkspace` is fire-and-forget and re-checks the
  // still-default-title guard itself, so this wrapper only resolves the
  // text and hands straight off to the unmodified `handleSubmit` — the
  // send path is byte-for-byte what it was.
  const handleCurrentCheckoutFirstSubmit = useCallback(
    (textOverride?: string, options?: { continueRun?: boolean }) => {
      if (sendInFlightRef.current) return;
      if (!threadId) return;
      const rawText = (
        typeof textOverride === "string" ? textOverride : draft
      ).trim();
      if (!rawText) return;
      if (paneWorkspaceId && workspaceProjectRoot && !parseBtwCommand(rawText)) {
        autoNameWorkspace(paneWorkspaceId, rawText);
      }
      handleSubmit(textOverride, options);
    },
    [draft, threadId, paneWorkspaceId, workspaceProjectRoot, handleSubmit],
  );

  const composerOnSubmit =
    messages.length === 0 && !isHomeWorkspace && workspaceProjectRoot !== null
      ? handleCurrentCheckoutFirstSubmit
      : handleSubmit;

  const inputLink = conversationSearchJumpRequest?.pendingInput;
  const [selectedInputId, setSelectedInputId] = useState<string | null>(null);
  const pendingInputRef = useRef<HTMLDivElement>(null);
  const callbackLink = inputLink?.kind === "callback_question" ? inputLink.id : null;
  const pendingUserInput = useMemo(() => {
    const pending = messages.filter(
      (item): item is PermissionRequestItem =>
        item.kind === "permission_request" &&
        item.request_kind === "user-input" && item.resolution.state === "pending",
    );
    return pending.find((item) => item.request_id === (callbackLink ?? selectedInputId))
      ?? pending[0] ?? null;
  }, [messages, callbackLink, selectedInputId]);

  useEffect(() => {
    if (!callbackLink || pendingUserInput?.request_id !== callbackLink ||
        !conversationSearchJumpRequest || !pendingInputRef.current) return;
    pendingInputRef.current.focus({ preventScroll: true });
    setSelectedInputId(callbackLink);
    clearConversationSearchJump(conversationSearchJumpRequest.nonce);
  }, [callbackLink, pendingUserInput, conversationSearchJumpRequest, clearConversationSearchJump]);

  const handleSubmitUserInput = useCallback(
    (output: AskUserQuestionOutput) => {
      if (!pendingUserInput || pendingUserInput.kind !== "permission_request") {
        return Promise.resolve();
      }
      return handleRespond(
        pendingUserInput.request_id,
        {
          decision: "allow",
          updated_input: provider === "opencode" ? output : {
            ...output,
            answers: Object.fromEntries(Object.entries(output.answers).map(
              ([question, answer]) => [question, questionAnswerText(answer)],
            )),
          },
        },
        true,
      );
    },
    [pendingUserInput, handleRespond, provider],
  );

  const handleSkipUserInput = useCallback(() => {
    if (!pendingUserInput || pendingUserInput.kind !== "permission_request") {
      return;
    }
    void handleRespond(pendingUserInput.request_id, {
      decision: "deny",
      message: USER_INPUT_SKIPPED_MESSAGE,
    });
    requestAnimationFrame(() => {
      paneRootRef.current
        ?.querySelector<HTMLTextAreaElement>(
          '[data-testid="composer-wrapper"] textarea',
        )
        ?.focus();
    });
  }, [pendingUserInput, handleRespond]);

  const secretRequests = useSecretRequests(threadId);
  const pendingInputPanelEl =
    pendingUserInput && pendingUserInput.kind === "permission_request" ? (
      <ComposerPendingInputPanel
        key={pendingUserInput.request_id}
        item={pendingUserInput}
        panelRef={pendingInputRef}
        onSubmit={handleSubmitUserInput}
        onSkip={handleSkipUserInput}
      />
    ) : null;

  const durableTasks = useDurableTasks(threadId);
  const delegationOccupant = useDelegationOccupant({
    messages,
    threadId,
    streaming: transcriptStreaming,
    onOpen: openDelegatedChat,
    onStop: stopDelegatedTask,
  });
  const subagentOccupant = useSubagentOccupant({
    messages,
    threadId,
    streaming: transcriptStreaming,
    onJump: handleJumpToSubagentCard,
  });
  const monitoringOccupant = useMonitoringOccupant({
    monitoring: !!isMonitoring,
    reason: monitoringReason,
    threadId,
    onStop: handleStopMonitoring,
  });
  const queued = useMemo(() => queuedMessages(messages), [messages]);
  useSavedQueueRestore(threadId, hydratedThreadId === threadId, hydrationPass);
  const errorOccupant = useMemo(
    () => sessionErrorOccupant(messages, transcriptStreaming),
    [messages, transcriptStreaming],
  );
  const usageLimit = useAgentChatStore((s) =>
    threadId ? (s.threads[threadId]?.usageLimit ?? null) : null,
  );
  const usageLimitProvider = usageLimit?.provider ?? null;
  const handleUsageResume = useCallback(async () => {
    if (!threadId || !usageLimitProvider) return;
    await agentChatResumeAfterUsageLimit(usageLimitProvider, threadId);
  }, [threadId, usageLimitProvider]);
  const handleUsageCancel = useCallback(async () => {
    if (!threadId || !usageLimitProvider) return;
    await agentChatCancelUsageResume(usageLimitProvider, threadId);
  }, [threadId, usageLimitProvider]);
  const usageOccupant = useUsageLimitOccupant({
    usageLimit,
    threadId,
    streaming: transcriptStreaming,
    onResume: handleUsageResume,
    onCancel: handleUsageCancel,
  });
  const resumableInterrupted = interrupted && usageLimit === null;
  const storedGoal = useAgentChatStore((s) =>
    threadId ? (s.threads[threadId]?.goal ?? null) : null,
  );
  const providerCommands = useProviderCommandsStore(
    useMemo(() => selectProviderCommands(provider, cwd, threadId), [provider, cwd, threadId]),
  ).commands;
  const loadProviderCommands = useProviderCommandsStore((s) => s.loadCommands);
  const hasGoal = storedGoal !== null;
  useEffect(() => {
    if (conversationWritable && hasGoal) void loadProviderCommands(provider, cwd, false, threadId);
  }, [conversationWritable, hasGoal, provider, cwd, threadId, loadProviderCommands]);
  const [messageJumpRequest, setMessageJumpRequest] = useState<{
    itemId: string;
    turnId?: string | null;
    nonce: number;
  } | null>(null);
  const goalCutOff =
    storedGoal !== null && resumableInterrupted && !transcriptStreaming;
  const goalLastRun = useMemo(
    () => (goalCutOff ? goalLastActivity(messages) : null),
    [goalCutOff, messages],
  );
  const goalSourceId = storedGoal?.sourceMessageId ?? null;
  const goalSourceInTranscript = useMemo(
    () => goalSourceId !== null && messages.some((m) => m.id === goalSourceId),
    [messages, goalSourceId],
  );
  const stripGoal = useMemo<StripGoal | null>(() => {
    const goal = resolveThreadGoal(
      storedGoal,
      resumableInterrupted && !transcriptStreaming,
    );
    if (!goal || !threadId) return null;
    const phrases = buildGoalPhrases({
      commands: providerCommands,
      goalText: goal.text,
    });
    return {
      goal,
      resumePhrase: phrases.resume,
      onResume: () => handleSubmit(phrases.resume, { continueRun: true }),
      onClear: () => handleSubmit(phrases.clear, { continueRun: true }),
      onEditResume: () => {
        const current =
          useAgentChatStore.getState().threads[threadId]?.inputDraft ?? "";
        setInputDraft(
          threadId,
          current.trim() ? `${phrases.resume}\n\n${current}` : phrases.resume,
        );
        requestAnimationFrame(() => {
          paneRootRef.current
            ?.querySelector<HTMLTextAreaElement>(
              '[data-testid="composer-wrapper"] textarea',
            )
            ?.focus();
        });
      },
      onCopy: () => {
        void copyToClipboard(goal.text).then((ok) => {
          if (ok) toast.success("Goal copied");
          else toast.error(COPY_FAILED_MESSAGE);
        });
      },
      onJump: goalSourceInTranscript
        ? () =>
            setMessageJumpRequest((current) => ({
              itemId: goal.sourceMessageId,
              nonce: (current?.nonce ?? 0) + 1,
            }))
        : null,
      stopped: goalLastRun
        ? {
            at: goalLastRun.at,
            after: goalLastRun.snippet,
            onJump: goalLastRun.itemId
              ? () =>
                  setMessageJumpRequest((current) => ({
                    itemId: goalLastRun.itemId!,
                    turnId: goalLastRun.turnId,
                    nonce: (current?.nonce ?? 0) + 1,
                  }))
              : null,
          }
        : null,
    };
  }, [
    storedGoal,
    resumableInterrupted,
    transcriptStreaming,
    threadId,
    providerCommands,
    handleSubmit,
    setInputDraft,
    goalSourceInTranscript,
    goalLastRun,
  ]);
  const pendingApprovalOccupant = useMemo(
    () =>
      conversationWritable
        ? approvalOccupant(messages, {
            onRespond: mobile ? undefined : (requestId, decision) => {
              void handleRespond(requestId, decision);
            },
            onJump: (itemId) =>
              setMessageJumpRequest((current) => ({
                itemId,
                nonce: (current?.nonce ?? 0) + 1,
              })),
          })
        : null,
    [conversationWritable, messages, handleRespond, mobile],
  );
  const steerNextQueued = useCallback(() => {
    const next = queued.find((m) => !m.queued?.saved);
    if (!next?.queued || !conversationWritable || !capabilities?.supports_steering || !transcriptStreaming) {
      return false;
    }
    handleSteerQueued(next.queued.queuedId);
    return true;
  }, [queued, conversationWritable, capabilities?.supports_steering, transcriptStreaming, handleSteerQueued]);
  const editLastQueued = useCallback(() => {
    const last = queued[queued.length - 1];
    if (!last || !conversationWritable || queueEditor.editingId) return false;
    queueEditor.begin(last);
    return true;
  }, [queued, conversationWritable, queueEditor]);
  const childInput = childInputOccupant(durableTasks.tasks, !!pendingUserInput || !!pendingApprovalOccupant, openDelegatedChat, openRemoteTask);
  const remoteTasksRow = conversationWritable &&
    remoteTasksOccupant(remoteTasks, () => void remoteTasks.retrySubscription());
  const tasksOpen = rightPanelTab === "tasks";
  const stripTasks = useMemo(
    () =>
      taskSummary && paneWorkspaceId
        ? { summary: taskSummary, open: tasksOpen, onToggle: handleTasksClick }
        : null,
    [taskSummary, paneWorkspaceId, tasksOpen, handleTasksClick],
  );
  const occupants = enteredSubagent
    ? [remoteTasksRow]
    : [
        pendingApprovalOccupant,
        errorOccupant,
        usageOccupant,
        monitoringOccupant,
        childInput,
        delegationOccupant,
        subagentOccupant,
        remoteTasksRow,
      ];
  const visibleGoal = enteredSubagent ? null : stripGoal;
  const visibleTasks = enteredSubagent ? null : stripTasks;
  const showQueue = !enteredSubagent && threadId && queued.length > 0;
  const stripEl = visibleGoal || visibleTasks || showQueue || occupants.some(Boolean) ? (
    <ComposerStrip
      key={threadId ?? "no-thread"}
      goal={visibleGoal}
      tasks={visibleTasks}
      occupants={occupants}
      queue={
        showQueue ? (
          <QueuedTurnsList
            mobile={mobile}
            threadId={threadId}
            provider={provider}
            queued={queued}
            editor={queueEditor}
            streaming={transcriptStreaming}
            canSteer={conversationWritable && !!capabilities?.supports_steering}
            onSteer={handleSteerQueued}
            onInterrupt={handleSendQueuedNow}
            onRemove={handleCancelQueued}
            requestSendAnchor={requestSendAnchor}
            clearSendAnchor={clearSendAnchor}
          />
        ) : null
      }
    />
  ) : null;

  const [paneDragDepth, setPaneDragDepth] = useState(0);
  const handlePaneDragEnter = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    setPaneDragDepth((depth) => depth + 1);
  }, []);
  const handlePaneDragLeave = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    setPaneDragDepth((depth) => Math.max(0, depth - 1));
  }, []);
  const resetPaneDrag = useCallback(() => setPaneDragDepth(0), []);
  useEffect(() => {
    if (paneDragDepth === 0) return;
    window.addEventListener("dragend", resetPaneDrag);
    window.addEventListener("drop", resetPaneDrag);
    return () => {
      window.removeEventListener("dragend", resetPaneDrag);
      window.removeEventListener("drop", resetPaneDrag);
    };
  }, [paneDragDepth, resetPaneDrag]);

  const paneRootRef = useRef<HTMLDivElement | null>(null);
  const placingCaret = useRef(false);
  const emptyAndActive = active && !mobile && conversationWritable &&
    !hydrating && transcriptMessages.length === 0;
  useLayoutEffect(() => {
    if (!emptyAndActive || isTouchScreen() || document.activeElement !== document.body) return;
    const input = paneRootRef.current?.querySelector<HTMLTextAreaElement>("[data-composer-input]");
    if (!input) return;
    placingCaret.current = true;
    try {
      input.focus({ preventScroll: true });
    } finally {
      placingCaret.current = false;
    }
  }, [emptyAndActive]);
  const composerRegionRef = useRef<HTMLDivElement | null>(null);
  const hasTranscript = !!views && transcriptMessages.length > 0 && !enteredSubagent;
  useEffect(() => {
    if (!hasTranscript) return;
    const region = composerRegionRef.current;
    const root = paneRootRef.current;
    if (!region || !root || typeof ResizeObserver === "undefined") return;

    let viewport: HTMLElement | null = null;
    let prevTop = 0;
    let prevClient = 0;
    let prevScrollHeight = 0;
    const snapshot = () => {
      if (!viewport) return;
      prevTop = viewport.scrollTop;
      prevClient = viewport.clientHeight;
      prevScrollHeight = viewport.scrollHeight;
    };
    const bind = () => {
      const next = root.querySelector<HTMLElement>(
        "[data-transcript-viewport]",
      );
      if (next === viewport) return;
      viewport?.removeEventListener("scroll", snapshot);
      viewport = next;
      viewport?.addEventListener("scroll", snapshot, { passive: true });
      snapshot();
    };

    let lastHeight = -1;
    const publish = () => {
      const height = region.getBoundingClientRect().height;
      if (height === lastHeight) return false;
      lastHeight = height;
      root.style.setProperty("--composer-overlay-height", `${height}px`);
      return true;
    };
    publish();
    bind();
    const observer = new ResizeObserver(() => {
      const wasAtEnd = prevTop >= prevScrollHeight - prevClient - 2;
      const changed = publish();
      bind();
      if (!viewport || !changed) return;
      if (wasAtEnd) viewport.scrollTop = viewport.scrollHeight;
      snapshot();
    });
    observer.observe(region);
    return () => {
      observer.disconnect();
      viewport?.removeEventListener("scroll", snapshot);
      root.style.removeProperty("--composer-overlay-height");
    };
  }, [hasTranscript]);

  const handleReadingBackChange = useCallback((readingBack: boolean) => {
    composerRegionRef.current?.toggleAttribute("data-reading-back", readingBack);
  }, []);

  const handleRemoveAttachment = useCallback((id: string) => {
    if (!threadId) return;
    const staged = useAgentChatStore.getState().threads[threadId]
      ?.stagedAttachments.find((a) => a.id === id)?.stagedImage;
    if (staged) discardStagedImage(staged.path);
    removeStagedAttachment(threadId, id);
  }, [threadId, removeStagedAttachment]);
  const handleDelegateTask = useCallback(() => {
    if (threadId) setDelegateDialogThread(threadId);
  }, [threadId]);
  const handleDraftChange = useCallback((next: string) => {
    if (!conversationWritable) return;
    if (threadId) {
      setInputDraft(threadId, next);
      return;
    }
    pendingSessionDraftRef.current = next;
    setPendingSessionDraft(next);
  }, [conversationWritable, threadId, setInputDraft]);

  const retainStartupComposer = startupThreadRef.current !== null &&
    (!threadId || startupThreadRef.current === threadId) &&
    (!pane.thread_id || pane.thread_id === startupThreadRef.current);
  const conversationCheckNotice = (
    <div className="pointer-events-auto mx-auto max-w-3xl px-4 py-4 text-body text-muted-foreground" role="status">
      {sessionMetadata?.threadId === threadId && sessionMetadata.error ? (
        <>
          <p>Could not check conversation: {sessionMetadata.error}</p>
          <Button variant="ghost" size="sm" onClick={() => {
            seedAttemptedRef.current = null;
            setMetadataRetry((n) => n + 1);
          }}>
            Retry conversation check
          </Button>
        </>
      ) : <p>Checking conversation…</p>}
    </div>
  );
  const importResumeNotice = importedConversation && threadId && importResumeFailure?.threadId === threadId ? (
    <div role="alert" className="space-y-1 px-3 py-2 text-body">
      <p>Could not resume the CLI session. {importResumeFailure.message}</p>
      <Button variant="ghost" size="sm" onClick={() => {
        useChatDraftStore.getState().openImportedHistoryDraft(threadId, draft);
      }}>
        Start new chat with this history as context
      </Button>
    </div>
  ) : null;
  const composerEl = !conversationWritable && !retainStartupComposer ? conversationCheckNotice : (
    <Composer
      draft={draft}
      readOnly={!conversationWritable}
      cwd={cwd}
      isDraft={messages.length === 0 && !hydrating}
      focusOnMount={isSending || localSendFocusRef.current || focusComposerAfterPromotion}
      hasActiveGoal={hasGoal}
      zone1Override={zone1Override}
      belowComposerSlot={mobile ? undefined : contextRow}
      onSteerNextQueued={queued.length ? steerNextQueued : undefined}
      onEditLastQueued={queued.length ? editLastQueued : undefined}
      onCancelQueueEdit={queueEditor.editingId ? queueEditor.cancel : undefined}
      submitWhenEmpty={queueEditor.editingHasImages}
      stripSlot={importResumeNotice || !conversationWritable ? (
        <>{stripEl}{importResumeNotice}{!conversationWritable && conversationCheckNotice}</>
      ) : stripEl}
      paneDragActive={paneDragDepth > 0}
      provider={provider}
      workspaceId={paneWorkspaceId}
      threadId={threadId ?? (provider === "acp" ? pendingAcpThreadId : null)}
      model={model}
      permissionMode={permissionMode}
      effort={effort}
      contextWindow={contextWindow}
      serviceTier={serviceTier}
      activeModel={activeModel}
      effortLabelMap={effortLabelMap}
      permissionModes={permissionModes}
      ultrathinkInBodyText={ultrathinkInBodyText}
      streaming={streaming}
      supportsSteering={capabilities?.supports_steering ?? false}
      autoQueue={compacting || !!pendingApprovalOccupant}
      sending={isSending}
      interrupted={resumableInterrupted}
      onContinueRun={handleContinueRun}
      contextUsage={contextUsage}
      contextUsageSeedMaxTokens={contextUsageSeedMaxTokens}
      contextUsageProviderLabel={contextUsageProviderLabel}
      sessionReady={conversationWritable && sessionReady}
      sessionAwaitingIntent={sessionAwaitingIntent}
      configurationReady={conversationWritable && !importedConversation && !grokConfigurationBusy}
      showProviderPicker={ENABLE_PROVIDER_PICKER}
      mode={mode}
      stagedAttachments={stagedAttachments}
      onRemoveAttachment={handleRemoveAttachment}
      onToggleExpandPr={handleToggleExpandPr}
      onAttachFile={conversationWritable ? handleAttachFile : undefined}
      onAttachFolder={conversationWritable ? handleAttachFolder : undefined}
      onAttachIssue={conversationWritable ? handleAttachIssue : undefined}
      onAttachPr={conversationWritable ? handleAttachPr : undefined}
      onAttachSession={conversationWritable ? handleAttachSession : undefined}
      onDelegateTask={delegationAvailable && allowRuntimeIntent && threadId ? handleDelegateTask : undefined}
      onAttachImage={conversationWritable ? handleAttachImage : undefined}
      modelSupportsImages={provider === "acp" ? acpCatalog?.supports_images ?? false : activeModel?.supports_images ?? false}
      repoSupported={repoSupported}
      providerKind={workspaceProviderKind}
      providerCliInstalled={providerCliInstalled}
      providerAuthenticated={providerAuthenticated}
      onDraftChange={handleDraftChange}
      onSubmit={composerOnSubmit}
      onStop={handleStop}
      onProviderModelChange={handleProviderModelChange}
      onModelChange={handleModelChange}
      onPermissionModeChange={handlePermissionModeChange}
      onEffortChange={handleEffortChange}
      onContextWindowChange={handleContextWindowChange}
      onServiceTierChange={handleServiceTierChange}
      onModeActivate={handleModeActivate}
      onModeRemove={handleModeRemove}
    />
  );

  const debugBannerEl =
    mode === "debug" && hasDebugActivity && debugActivityResolved ? (
      <DebugCleanupBanner
        onCleanup={triggerDebugCleanup}
        busy={cleanupInFlight}
      />
    ) : null;

  return (
    <div
      ref={paneRootRef}
      data-agent-chat-pane=""
      className="relative flex h-full w-full flex-col bg-background"
      onDragEnter={handlePaneDragEnter}
      onDragLeave={handlePaneDragLeave}
      onDropCapture={resetPaneDrag}
      onFocusCapture={() => {
        if (allowRuntimeIntent && !placingCaret.current) observeProviderRuntimeIntent(provider);
      }}
      onKeyDownCapture={() => { if (allowRuntimeIntent) observeProviderRuntimeIntent(provider); }}
      onPointerDownCapture={() => { if (allowRuntimeIntent) observeProviderRuntimeIntent(provider); }}
    >
      {conversationWritable && (
        <ProviderStatusNotice provider={provider} workspaceId={paneWorkspaceId} />
      )}
      {conversationWritable && <ProviderUpdateNotice provider={provider} threadId={threadId} remote={providerUpdatesRemote} />}
      {threadId && <DeliveryAttention key={threadId} threadId={threadId} />}
      {transcriptMessages.length === 0 && !hydrating ? (
        <ChatHomeLanding composer={composerEl} workspaceId={paneWorkspaceId} />
      ) : (
        <>
          {!views || transcriptMessages.length === 0 ? (
            <TranscriptSkeleton />
          ) : enteredSubagent ? (
            <>
              <views.ThreadSubagentView
                messages={messages}
                subagentId={enteredSubagent.id}
                workspaceId={workspaceIdForPane}
                cwd={cwd}
                inMain
                focusedChild={focusedChild}
                onOpenChild={handleEnterSubagent}
                onOpenParent={showSubagentParent}
              />
              {stripEl}
            </>
          ) : (
            <ChatForkProvider
              threadId={threadId}
              provider={provider}
              workspaceId={workspaceIdForPane}
              messages={transcriptMessages}
              busy={transcriptStreaming}
              enabled={conversationWritable}
            >
            <views.ChatTranscript
              messages={transcriptMessages}
              streaming={transcriptStreaming}
              compacting={compacting}
              stalled={stalled}
              onStop={conversationWritable ? handleStop : undefined}
              interrupted={interrupted}
              sendAnchor={sendAnchor}
              positionedNonceRef={sendAnchorPositionedNonceRef}
              threadKey={threadId}
              subagentJumpRequest={subagentJumpRequest}
              conversationSearchJumpRequest={conversationSearchJumpRequest}
              onConversationSearchJumpHandled={clearConversationSearchJump}
              messageJumpRequest={messageJumpRequest}
              sessionStartedAt={sessionStartedAt}
              provider={provider}
              runtimeIntentAllowed={allowRuntimeIntent}
              passive={!conversationWritable || importedConversation}
              remoteTaskScope={remoteTaskScope}
              onRespondToRequest={conversationWritable ? handleRespond : () => Promise.resolve()}
              onAcceptPlan={conversationWritable ? handleAcceptPlan : () => {}}
              onRejectPlan={conversationWritable ? handleRejectPlan : () => {}}
              onCancelQueued={conversationWritable ? handleCancelQueued : () => {}}
              onSendQueuedNow={conversationWritable ? handleSendQueuedNow : () => {}}
              onSteerQueued={conversationWritable && capabilities?.supports_steering ? handleSteerQueued : undefined}
              turnCheckpointByNonce={turnCheckpointByNonce}
              onRevertTurn={conversationWritable && !isRemoteClient() ? handleRequestTurnRevert : undefined}
              revertingTurnIndex={revertingTurnIndex}
              onEnterSubagent={handleEnterSubagent}
              workspaceId={workspaceIdForPane}
              cwd={cwd}
              onReadingBackChange={handleReadingBackChange}
            />
            </ChatForkProvider>
          )}
          {!enteredSubagent && <div
            ref={composerRegionRef}
            data-composer-region=""
            className="pointer-events-none absolute inset-x-0 bottom-0 z-10 pt-3.5"
          >
            {/* One stack in a bottom-anchored scroller on short screens.
                The input and Send stay reachable as pending cards grow. */}
            <div className={mobile ? "shrink-0" : "contents"}>
            {conversationWritable && pendingInputPanelEl}
            {conversationWritable && (
              <SecretRequestPanel requests={secretRequests} />
            )}
            {conversationWritable && threadId && (
              <AsyncQuestionPanel
                threadId={threadId}
                working={streaming}
                hydrating={hydrating}
                focusRequest={inputLink?.kind === "question" ? conversationSearchJumpRequest : null}
                onFocusHandled={clearConversationSearchJump}
                items={messages.filter(
                  (
                    m,
                  ): m is import("@/lib/agent-chat/types").AsyncQuestionItem =>
                    m.kind === "async_question",
                )}
              />
            )}
            {conversationWritable && debugBannerEl && (
              <div className="pointer-events-auto">{debugBannerEl}</div>
            )}
            {mobile && conversationWritable && !enteredSubagent && paneWorkspaceId && (
              <MobileComposerChips workspaceId={paneWorkspaceId} />
            )}
            {composerEl}
            </div>
          </div>}
        </>
      )}
      <DebugExitDialog
        open={debugExitDialog !== null}
        onChoose={(choice) => debugExitDialog?.resolve(choice)}
      />
      {threadId && <DelegateTaskDialog
        key={JSON.stringify([pane.pane_id, threadId])}
        open={delegateDialogThread === threadId && conversationWritable}
        paneId={pane.pane_id}
        threadId={threadId}
        writable={conversationWritable && sessionReady}
        onOpenChange={open => setDelegateDialogThread(open && conversationWritable ? threadId : null)}
        onLaunched={() => { void remoteTasks.refresh(); }}
      />}
      {viewedRemoteTask && <Dialog open onOpenChange={open => { if (!open) setRemoteTaskView(null); }}>
        <DialogContent showCloseButton={false} className="flex max-h-[calc(100dvh-4rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
          <DialogTitle className="sr-only">Remote task</DialogTitle>
          <DialogDescription className="sr-only">Actual output from the selected host. The parent conversation remains here.</DialogDescription>
          <RemoteTaskDetail task={viewedRemoteTask} paneId={pane.pane_id} writable={conversationWritable} onBack={() => setRemoteTaskView(null)} />
        </DialogContent>
      </Dialog>}
      <RevertTurnDialog
        key={revertTarget ? `${threadId}:${revertTarget.turn_index}` : undefined}
        checkpoint={revertTarget}
        turnCount={
          revertTarget
            ? turnCheckpoints.filter(
                (checkpoint) => checkpoint.turn_index >= revertTarget.turn_index,
              ).length
            : 0
        }
        reverting={revertingTurnIndex !== null}
        onOpenChange={(open) => {
          if (!open) setRevertTarget(null);
        }}
        onConfirm={(restoreFiles) => void handleConfirmTurnRevert(restoreFiles)}
      />
    </div>
  );
}

// Frozen module-scope sentinels: a null-thread read has to hand back the
// SAME array every time or the `?? []` fallback silently defeats the
// identity checks the memoized transcript depends on.
const EMPTY_MESSAGES = Object.freeze([]) as unknown as ChatViewItem[];
const EMPTY_ATTACHMENTS = Object.freeze([]) as unknown as Attachment[];
const EMPTY_EFFORT_LABELS = Object.freeze({});
const NO_CHAT_WORKFLOWS: ChatWorkflowLink[] = [];
