import { DeliveryAttention } from "./DeliveryAttention";
import { useDurableTasks } from "@/lib/agent-chat/durable-tasks";
import { SERVICE_TIER_FALLBACK_PREFIX } from "@/lib/agent-chat/runtime-notice";
import { resolveServiceTier } from "@/lib/agent-chat/model-resolution";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { parseMessageDelivery, STEERING_UNAVAILABLE } from "@/lib/agent-chat/message-delivery";
import { AsyncQuestionPanel } from "./AsyncQuestionPanel";
import { useNativeCapabilities } from "./use-native-capabilities";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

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
import { codexTurnPermissionOverride } from "@/lib/agent-chat/mode-compatibility";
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
import { findSubagentView, subagentOrdinal } from "@/lib/agent-chat/subagents";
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

import { ChatTranscript } from "./ChatTranscript";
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
import { Composer } from "./Composer";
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
import { SubagentBreadcrumb } from "./SubagentBreadcrumb";
import { SubagentView } from "./SubagentView";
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

// Kept for parity with Step 1's export shape. The pane tree renderer
// passes the pane snapshot verbatim; nothing else imports this type.
type AgentChatPaneNode = Extract<PaneNodeSnapshot, { kind: "agent_chat" }>;

// Step 12 Stage 4 — flipped on. The picker is now the unified
// `MultiProviderModelPicker` (provider rail + searchable model list)
// that replaces the side-by-side `ProviderPicker + ModelPicker` pair.
// Codex now ships proper `permission_modes` so the original
// `set_permission_mode` concern is moot; OpenCode is federated through
// `sub_provider`. The picker is the only entry point for provider
// switching from inside an existing pane.
const ENABLE_PROVIDER_PICKER = true;

/** Human-readable agent names for the context meter's auto-compaction
 *  note ("Claude automatically compacts its context…"). Kept separate
 *  from the picker's provider labels because this one reads as the
 *  sentence's subject. */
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

/** Step 8 Stage 7 — issue/PR fetches go stale at this age. On send,
 *  we re-fetch any GitHub-kind attachment whose `fetchedAt` is older
 *  so the agent always sees fresh detail (state flips, new comments)
 *  even if the user kept the picker open for a few minutes before
 *  hitting Enter. Lines up with the gh detail cache TTL on the Rust
 *  side so a re-fetch is cheap when the cached value is still warm. */
const STALE_ATTACHMENT_THRESHOLD_MS = 60_000;

/** The composer draft after a failed send: the sent text goes back ahead of
 *  anything typed while the send was in flight, never twice. */
function draftAfterFailedSend(sent: string, current: string): string {
  return current.trim() === sent ? current : mergeRevertedDraft(sent, current);
}

/** Synthetic user prompt fired when the user invokes Debug-mode
 *  cleanup. The grep pattern carries no comment-prefix so the model
 *  finds CODEMUX_DEBUG markers across every language Claude touched. */
const CLEANUP_PROMPT = `Search for \`CODEMUX_DEBUG\` across the project and remove every line containing that marker. Also remove any surrounding debug-only scaffolding (variable declarations, imports) that were added solely to support those markers. After removing, run a final grep to verify zero matches remain.`;

/** Step 8 Stage 7 — animated GIF detection. Anthropic's image API
 *  rejects animated GIFs (only the first frame is read, and that
 *  often produces confusing errors). We detect at attach time and
 *  reject with a clear toast rather than letting the SDK surface a
 *  cryptic 400. The GIF89a spec frames each animation cycle with a
 *  Graphic Control Extension marker (`0x21 0xF9 0x04`); a static
 *  GIF has 0–1, an animated GIF has 2+. The scan walks the entire
 *  file but bails early on the second hit so even multi-MB animated
 *  GIFs cost milliseconds. */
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

export function AgentChatPane({ pane }: { pane: AgentChatPaneNode }) {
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
  // Stable draft identity lets an unbound custom pane select a harness before
  // launching anything. Native providers retain their existing startup path.
  const [pendingAcpThreadId] = useState(() => initialProvider === "acp" ? `chat-${pane.pane_id}-acp-${randomUUID()}` : "");
  const pendingAcpAgentId = useCustomAcp(s => s.selections[pendingAcpThreadId]);
  const [pendingAcpModel, setPendingAcpModel] = useState<string | null>(null);
  const [sessionMetadata, setSessionMetadata] = useState<{
    threadId: string;
    imported: boolean;
    error: string | null;
  } | null>(null);
  const [metadataRetry, setMetadataRetry] = useState(0);
  // Only a locally initiated startup may retain its composer during verification.
  const startupThreadRef = useRef<string | null>(null);
  // Thread-keyed and fail-closed: cached models are not proof of provenance.
  // Include the incoming pane binding so a switch cannot expose the old composer.
  const metadataReady = !threadId || (sessionMetadata?.threadId === threadId && !sessionMetadata.error);
  const importedConversation = !!threadId && sessionMetadata?.threadId === threadId && sessionMetadata.imported;
  const conversationWritable = metadataReady && (!pane.thread_id || pane.thread_id === threadId);
  const allowRuntimeIntent = conversationWritable && !importedConversation;
  const [importResumeFailure, setImportResumeFailure] = useState<{ threadId: string; message: string } | null>(null);
  // Intent on this pane is also intent to know the provider's catalog: warm
  // it here so the effort / permission / model controls are populated by the
  // time the user reaches for them, instead of only after a picker opens.
  // Persisted catalogs paint first; this is the background refresh behind
  // them, and it shares the picker's singleflight so nothing runs twice.
  useEffect(() => {
    if (!allowRuntimeIntent || !providerRuntimeIntent) return;
    void refreshProviderCapabilitiesForIntent(provider);
  }, [allowRuntimeIntent, providerRuntimeIntent, provider]);
  // A fresh pane intentionally waits for explicit user intent before it
  // starts a provider session. Keep text typed during that async startup
  // locally, then move it into the authoritative thread slice as soon as the
  // backend returns the thread id. Dropping onDraftChange while threadId was
  // null made the first keystrokes disappear on slower provider launches.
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
  // Session-created timestamp for the transcript's top-of-thread marker
  // (design D2). Resolved from the persisted sessions list, keyed by the
  // active thread id; `undefined` until it resolves (or when no record
  // matches) so ChatTranscript falls back to the plain "Session started"
  // divider.
  const [sessionStartedAt, setSessionStartedAt] = useState<number | undefined>(
    undefined,
  );
  const [starting, setStarting] = useState(false);
  const [restarting, setRestarting] = useState(false);
  // React state does not update synchronously. Keep a ref beside it so two
  // delayed model-set failures cannot both begin a native-session rebuild
  // before the next render observes `restarting=true`.
  const restartInFlightRef = useRef(false);
  // Optimistic in-flight flag mirroring the reference impl's
  // `isSendBusy` (ChatView.tsx:406). Set synchronously on submit so
  // the button disables BEFORE the backend's Running event
  // round-trips.
  //
  // NOTE: `isSending` is useState (drives the render), but rapid-fire
  // Enter presses in the SAME JS tick don't see the updated state —
  // the `useCallback` closure captured the pre-set snapshot. The
  // reference impl pairs the state with a `sendInFlightRef.current`
  // synchronous guard (ChatView.tsx:2458) for exactly this reason:
  // refs mutate synchronously, so the second call within the same
  // tick sees the flag the first one just set. We do the same.
  const [isSending, setIsSending] = useState(false);
  const localSendFocusRef = useRef(false);
  const sendInFlightRef = useRef(false);

  // Stage 6 Debug-mode cleanup affordances. The exit dialog opens when
  // the user removes the Debug pill while CODEMUX_DEBUG markers exist;
  // the busy flag disables the in-banner Clean up button while the
  // synthetic cleanup turn is in flight.
  const [debugExitDialog, setDebugExitDialog] = useState<{
    resolve: (choice: DebugExitChoice) => void;
  } | null>(null);
  // The `cleanupInFlight` state drives the banner's busy label; the
  // ref is the synchronous race guard. Same trick as `sendInFlightRef`
  // — React state updates aren't visible to a second click that fires
  // in the same tick (the closure already captured `cleanupInFlight =
  // false`), so the ref provides the actual single-fire guarantee.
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

  // Step 8 Stage 4 — preflight GitHub status. We check on mount + on
  // cwd change so a workspace swap doesn't leave the popup acting on
  // a stale answer. `null` means "not yet known" — the popup keeps
  // GitHub entries disabled while we wait so the user never sees the
  // entry flip from enabled to disabled. Errors fall back to `false`
  // (treat as not-a-github-repo) which gives the user a reachable
  // disabled-state instead of a crashing popup.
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
      // One host-scoped probe answers all three halves. Asking `gh`
      // whether it is signed in — as this used to — said nothing about a
      // GitLab checkout, so the menu offered entries the CLI could not
      // serve while the copy beside them named a different tool.
      const status = await fetchProviderAuth(cwd);
      if (cancelled) return;
      setRepoSupported(status.supported);
      setProviderCliInstalled(status.installed);
      // A missing CLI cannot be signed in, so it counts as not
      // authenticated: leaving this `null` ("question doesn't apply")
      // read as "not known to be broken" downstream and left the
      // hosting attach rows enabled onto a picker that can only error.
      // `providerCliInstalled` carries the difference in the hint copy.
      setProviderAuthenticated(status.installed && status.authenticated);
    })();
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  // Stage C race fix: when the pane was just created by
  // `materializeAndSend` → `agent_chat_create_pane`, its `thread_id`
  // starts as `null` and only flips to the draft's pre-minted value
  // once the `agent_chat_start_session` emit lands on the frontend.
  // If mount happens inside that race window, the original `useState`
  // initialiser captured `null` and the mount effect below would mint
  // a fresh thread id + start a duplicate session — orphaning the
  // slice materialise seeded with the draft's thread id. This
  // prop-sync effect catches up whenever `pane.thread_id` becomes
  // non-null after mount.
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

  // Stage C race fix (belt to the above suspender): if `pane.thread_id`
  // is still null at mount but a promoted draft claims this workspace,
  // use the draft's pre-minted thread id directly. Materialize already
  // started the session server-side — AgentChatPane just subscribes.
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
  // Promotion metadata intentionally survives for a short cleanup window,
  // but focus handoff is a one-shot concern. Consume the signal after the
  // replacement Composer has had its mount effect; otherwise an unrelated
  // remount during that grace period could steal focus later.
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
  // Recovery fallback: if materialize made it past pane-creation but
  // failed during start_session / send_turn, the draft has
  // `materializedTo` set and `promotedTo` still null. The existing
  // `promotedDraftThreadId` selector above doesn't match — it only
  // looks for fully-promoted drafts. The mount effect below uses this
  // to finish the half-completed materialise: adopt the orphan thread
  // id, start the session that step 3 never managed, and call
  // `markPromoted` so we don't loop.
  // `useShallow` is REQUIRED here. The selector synthesises a fresh
  // object literal whenever a match exists, so default `Object.is`
  // equality would treat every render as a state change and trigger
  // an infinite re-render loop ("Maximum update depth exceeded").
  // `useShallow` does a shallow per-key comparison and returns the
  // previous reference when the field values are unchanged.
  const recoveryDraft = useChatDraftStore(
    useShallow((s) => {
      if (!workspaceIdForPane) return null;
      // Pane-scoped match — see promotedDraftThreadId for the same
      // rationale. A fresh second chat pane in the same workspace
      // must NOT inherit the first pane's partially-materialised
      // recovery state.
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
  // A pane is "home-rooted" if its workspace's project_root matches
  // the cached $HOME. This replaces the legacy `workspace_type ===
  // "home"` check since the Home singleton was retired in Stage B of
  // the Home rework.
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
  // Which hosting product this pane's workspace talks to, so the
  // composer's attach rows and preflight hints name the right product
  // and CLI. A scalar selector, so it only re-renders on a real change.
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
  // Identity of the pane's workspace, for the current-checkout
  // first-send rename (see `handleCurrentCheckoutFirstSubmit`). A plain
  // scalar, so this selector doesn't re-render on unrelated snapshot
  // churn. The workspace's CURRENT title is deliberately not read here —
  // `autoNameWorkspace` re-reads it after its AI call resolves, which is
  // the only moment the guard is meaningful.
  const paneWorkspaceId = useAppStore(
    (s) => workspaceIdForPane ?? selectActiveWorkspaceId(s) ?? null,
  );
  const workflowsAvailable = useWorkflowsAvailable(paneWorkspaceId);
  useEffect(() => {
    // A brand-new conversation has no transcript to hydrate; its composer is
    // usable as soon as the pane mounts. Scope this to its owning workspace so
    // a late effect from rapid switch A cannot complete switch B's trace.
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
  // The pane workspace's actual checked-out branch (from the workspace
  // snapshot's git watcher). Thread Scope prefers this over the branch
  // picker's main/master heuristic for the "current checkout" display,
  // since it's the real answer to "which branch am I on?".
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
  // Skills registry for send-time `/skill-name` token resolution. The
  // store dedupes loads behind a 60s TTL, so reading without a load
  // call is fine — Composer's slash-popup effect ensures the registry
  // is hydrated by the time the user picks a skill.
  // `selectActiveSkills` filters out user-disabled skills so a
  // disabled `/release` token in the textarea is treated as plain
  // prose, not silently injected.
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

  // Chat-side capabilities for the active provider. `null` until the
  // refresh hook resolves (or when the backend errors — pickers render
  // a disabled "unavailable" state in that case).
  const native = useNativeCapabilities(provider, threadId);
  const nativeCapabilities = native.caps;
  const acpCatalog = useCustomAcp(s => selectedAcpCatalog(s, threadId));
  const capabilities = provider === "acp" ? acpCatalog?.capabilities ?? null : nativeCapabilities;

  // Field-level subscriptions, grouped by update cadence, instead of one
  // whole-slice read. Every store write mints a new slice object, so a
  // whole-slice subscription made the transcript's inputs look changed on
  // every keystroke even though `messages` had not moved. Each group below
  // returns reference-equal values while its own fields are untouched:
  // typing therefore leaves `timeline` identical, and the memo boundary on
  // `ChatTranscript` turns that into zero timeline rows rendered per
  // keystroke. (The pane itself still re-renders — it owns the composer.)
  const storedDraft = useAgentChatStore((s) =>
    threadId ? (s.threads[threadId]?.inputDraft ?? "") : "",
  );
  // The backend can publish our binding before start_session acknowledges it.
  // Keep the local draft until that acknowledgement transfers it to the slice.
  const draft = threadId && !(startupThreadRef.current === threadId && pendingSessionDraft)
    ? storedDraft : pendingSessionDraft;
  const timeline = useAgentChatStore(
    useShallow((s) => {
      const t = threadId ? s.threads[threadId] : undefined;
      return {
        messages: t?.messages ?? EMPTY_MESSAGES,
        streaming: t?.streaming ?? false,
        compacting: t?.compacting ?? false,
        // Dead-run detection (issue #154): the stall notice + interrupted /
        // Continue affordances read straight off the thread slice.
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
  // Tasks (the right-panel Tasks tab and the header pill) update on tool
  // events, not on keystrokes, so they get their own narrow subscription
  // rather than riding the timeline group: a task update must not invalidate
  // `messages`, and a keystroke must not invalidate `tasks`.
  const tasks = useAgentChatStore((s) =>
    threadId ? (s.threads[threadId]?.tasks ?? null) : null,
  );
  // The chip's spinner is a LIVE affordance, so `taskChipSummary` gates it
  // on the thread actually streaming rather than on the snapshot alone —
  // see the helper for why the durable plan can't settle itself.
  const taskSummary = useMemo(
    () => taskChipSummary(tasks, streaming),
    [tasks, streaming],
  );
  const handleTasksClick = useCallback(() => {
    if (paneWorkspaceId) toggleRightPanel?.(paneWorkspaceId, "tasks");
  }, [paneWorkspaceId, toggleRightPanel]);

  // A new pane binding is published before startup persists its canonical
  // session. Existing/hydrating threads keep their task subscription intact.
  // SSH grant administration requires the desktop app. Local task state
  // is read through the remotely dispatchable delegation_local_context. A browser client
  // never subscribes rather than surfacing that refusal as an error.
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
    void primeChatMcp().catch(() => {
      /* best-effort */
    });
  }, [conversationWritable, messages.length]);

  // Subagent drill-in view state (locked decision 3): the pane swaps its
  // transcript body for a read-only sub-transcript and its sub-header for
  // a breadcrumb, but the composer stays wired to the parent thread. Kept
  // as local state; entering is triggered from the orchestration card, Esc
  // returns.
  const [enteredSubagentId, setEnteredSubagentId] = useState<string | null>(
    null,
  );
  const enteredSubagent = useMemo(
    () =>
      enteredSubagentId ? findSubagentView(messages, enteredSubagentId) : null,
    [messages, enteredSubagentId],
  );
  // The subagent vanished (thread switch / hydrate) — fall back to the
  // orchestrator so we never render a dangling breadcrumb.
  useEffect(() => {
    if (enteredSubagentId && !enteredSubagent) setEnteredSubagentId(null);
  }, [enteredSubagentId, enteredSubagent]);
  // Approval requests that bubbled from the entered subagent, mirrored
  // into the drill-in (locked decision 4).
  const enteredSubagentRequests = useMemo<PermissionRequestItem[]>(() => {
    if (!enteredSubagentId) return EMPTY_REQUESTS;
    return messages.filter(
      (m): m is PermissionRequestItem =>
        m.kind === "permission_request" && m.subagent_id === enteredSubagentId,
    );
  }, [messages, enteredSubagentId]);
  const handleEnterSubagent = useCallback((subagentId: string) => {
    setEnteredSubagentId(subagentId);
  }, []);
  // The right panel's Subagents pane can't drill in on its own — the
  // drill-in replaces this pane's transcript, so it's this pane's state.
  // It raises a one-shot request instead; consume and clear it here.
  const subagentEnterRequest = useUIStore((s) => s.subagentEnterRequest);
  useEffect(() => {
    if (!subagentEnterRequest || subagentEnterRequest.threadId !== threadId)
      return;
    setEnteredSubagentId(subagentEnterRequest.subagentId);
    useUIStore.getState().clearSubagentEnterRequest();
  }, [subagentEnterRequest, threadId]);
  const handleExitSubagent = useCallback(() => {
    setEnteredSubagentId(null);
  }, []);
  // Esc leaves the drill-in and returns to the orchestrator.
  useEffect(() => {
    if (!enteredSubagentId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        // Claims the key, so the composer's Escape-to-stop leaves the run be.
        e.preventDefault();
        setEnteredSubagentId(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enteredSubagentId]);
  // New-turn scroll contract (see `send-scroll-state.ts`). A submission is
  // an explicit navigation intent, not just a data update: the request names
  // the exact optimistic bubble by its `clientNonce` so the transcript can
  // position *that* row and reserve response space beneath it, and the
  // incrementing `nonce` keeps two identical sends distinguishable. Cleared
  // on failed-send rollback so a dead send leaves no phantom end space.
  const [sendAnchor, setSendAnchor] = useState<SendAnchorRequest | null>(null);
  const sendAnchorNonceRef = useRef(0);
  const requestSendAnchor = useCallback((clientNonce: string) => {
    sendAnchorNonceRef.current += 1;
    setSendAnchor({ clientNonce, nonce: sendAnchorNonceRef.current });
  }, []);
  // Nonce-matched so a late rollback cannot steal a newer send's anchor. The
  // transcript reads the transition to `null` as "release the reserved space".
  const clearSendAnchor = useCallback((clientNonce: string) => {
    setSendAnchor((current) =>
      current !== null && current.clientNonce !== clientNonce ? current : null,
    );
  }, []);
  // Which send nonce the transcript has already run its one-time positioning
  // scroll for. Owned here — above `MessageList` — because the anchor now
  // OUTLIVES the turn: it persists until the next send, a rollback, or a
  // thread switch, so the reserved space collapsing can never yank a parked
  // prompt mid-read. The price of that persistence is that a `MessageList`
  // remount on the same thread (the subagent drill-in/out swap below) sees
  // the still-live anchor again; this record is what tells it the prompt was
  // already parked, so it re-reserves the space without re-scrolling. (The
  // geometry makes that safe: with the spacer mounted, the end of content IS
  // the anchored position, so a remount's `initialScrollAtEnd` lands there.)
  const sendAnchorPositionedNonceRef = useRef<number | null>(null);
  // Switching threads within the pane must not resume the previous thread's
  // anchor; the transcript treats the change as a fresh hydrated open.
  useEffect(() => {
    setSendAnchor(null);
    sendAnchorPositionedNonceRef.current = null;
  }, [threadId]);
  // Combined live signal, so the optimistic window between Enter and the
  // backend's first `Running` reads as streaming in the transcript.
  const transcriptStreaming = streaming || isSending;
  // Grok applies model/reasoning changes to the native ACP session itself.
  // Freeze those controls for an active turn so its queued-input snapshot and
  // completion lifecycle cannot be invalidated by a mid-turn family switch.
  const grokConfigurationBusy =
    provider === "grok" && (transcriptStreaming || activeTurnId != null);
  // Counts finished transcript replays (hydrate, revert), so work that must
  // follow every replay (the saved queue) reruns for the same thread.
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
        // A revert is normally driven from this pane while nothing is
        // streaming, but the trigger is a backend event that another window
        // (or a remote client) can raise mid-run. Hardcoding `runLive: false`
        // told the cold replay "this run is dead", which paints a live thread
        // with the Run-interrupted divider and settles its in-flight subagent
        // cards. Ask instead — through the same helper hydrate uses, so a
        // rejected probe means "no information" here too rather than "dead".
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
  const [subagentJumpRequest, setSubagentJumpRequest] = useState<{
    cardId: string;
    nonce: number;
  } | null>(null);
  const handleJumpToSubagentCard = useCallback(
    (cardId: string) =>
      setSubagentJumpRequest((current) => ({
        cardId,
        nonce: (current?.nonce ?? 0) + 1,
      })),
    [],
  );
  // Monitoring: this pane's own status, straight off the shared
  // `pane_statuses` map the sidebar reads, so the docked bar and the sidebar
  // badge can never disagree about whether a watch loop is live. The reason
  // (when an agent supplied one via `codemux monitor start --reason`) rides
  // alongside in the runtime-only `manual_monitors` map.
  const isMonitoring = useAppStore(
    (s) => s.appState?.pane_statuses?.[pane.pane_id] === "monitoring",
  );
  const monitoringReason = useAppStore(
    (s) => s.appState?.manual_monitors?.[pane.pane_id] ?? null,
  );
  // Deliberately runs with or without a thread. A pane can read `monitoring`
  // purely from a `codemux monitor start` flag — no chat session involved —
  // and bailing out on a null thread would leave that pane's Stop button
  // spinning at "Stopping…" forever, on the only surface that can clear it.
  // The backend skips the thread-scoped half when there is no thread.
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
  // Context meter (composer footer). The snapshot rides on the thread
  // state, so it survives hydrate-replay and the silent-restart slice
  // migration for free. The seed only covers the window between the
  // session starting and its first usage report — the provider's own
  // `max_tokens` takes over the moment one lands.
  // Its own narrow subscription rather than a member of the `settings` group:
  // usage lands once per provider report while a turn streams, and folding it
  // into `settings` would re-run every settings consumer on each report.
  const contextUsage = useAgentChatStore((s) =>
    contextUsageForProvider(threadId ? (s.threads[threadId]?.contextUsage ?? null) : null, provider),
  );
  const contextUsageSeedMaxTokens = resolveContextWindowTokens(
    activeModel,
    contextWindow,
  );
  const contextUsageProviderLabel = CONTEXT_USAGE_PROVIDER_LABELS[provider];
  const effortLabelMap = capabilities?.effort_label_map ?? {};
  const permissionModes = capabilities?.permission_modes ?? null;
  const ultrathinkInBodyText = hasUltrathinkInBodyText(draft);

  // When capabilities arrive (or change), reset the thread's
  // permissionMode if it's orphaned for the active provider. Seeds
  // the default when the slice has no mode yet. Idempotent — fires
  // only when the current value actually needs to change.
  useEffect(() => {
    if (!threadId) return;
    if (!capabilities) return;
    const plan = planCapabilityCompatReset({
      capabilities,
      currentPermissionMode: permissionMode,
    });
    if (plan.resetPermissionMode !== undefined) {
      // null is a legitimate reset value (provider with no modes).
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

  // Seed the slice's picker config from the persisted session row
  // whenever the slice exists (threadId set) but has no model yet.
  // Three paths land in this state:
  //   (a) app restart — the pane snapshot still carries a thread_id,
  //       but the in-memory store was wiped, so `ensureThread` below
  //       creates a fresh empty slice. THIS is the restart bug: the
  //       DB row holds the user's chosen model / effort / context /
  //       permission mode + the durable `sdk_session_id`, none of
  //       which live in the wiped store.
  //   (b) resume from session history — `hydrateThread` rebuilds the
  //       transcript from persisted events, none of which carry the
  //       chosen model.
  //   (c) any future flow that pre-creates a slice without seeding
  //       the model (e.g. silent restart on a thread that never got
  //       a model assigned).
  //
  // We fetch `agent_chat_get_session(threadId)` (which — unlike the
  // history list — returns rows whose `sdk_session_id` is still null)
  // and seed model/effort/contextWindow/permissionMode from it,
  // falling back to the provider default only when the row (or its
  // model column) is absent. Fetching FIRST and seeding once avoids
  // flashing the Opus default and then swapping to the persisted
  // model. `resumeCursor` is restored from `sdk_session_id` and Codex's
  // saved catalog key so a
  // picker-triggered silent restart resumes the SDK session instead
  // of starting fresh.
  //
  // Provenance is fetched even for a warm, already-configured slice.
  // Race safety: we re-check the live
  // slice after the async fetch so a selection the user made while the
  // fetch was in flight is never clobbered. `seedAttemptedRef` (keyed
  // by thread id, released on teardown like the hydrate effect) keeps
  // StrictMode's double-mount from firing two fetches. Without this
  // seed, ReasoningPicker (which short-circuits on `!model`) renders
  // nothing and the user loses the effort / context-window picker.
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
      // The provider restores imported sessions' native configuration on send.
      if (record?.imported_from != null) return;
      // Never overwrite a value the user picked while the fetch was in
      // flight — the picker handlers write straight to the slice. The
      // guard is PER FIELD (not a single `model`-only bail): a user can
      // change permission-mode / effort / context — or nothing but the
      // model — during the in-flight window, and each field must be
      // protected independently. A field is only seeded when the live
      // slice still holds its unseeded sentinel (the `emptySlice`
      // default), i.e. the user hasn't touched it. `!current` means the
      // slice doesn't exist yet, so seeding is unconditionally safe.
      const current = useAgentChatStore.getState().threads[seedThreadId];
      // A model pick runs the compat planner, which OWNS effort/context
      // for the new model — so if the user picked a model mid-flight we
      // must not re-seed model/effort/context from the (now stale) row.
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
            // `emptySlice` predates multi-provider permission modes and
            // still uses Claude's default as its unseeded sentinel. Accept
            // either that legacy sentinel or this provider's native default
            // so an app-restart fetch can restore a persisted Codex choice
            // before capabilities hydrate.
            current.permissionMode === DEFAULT_THREAD_PERMISSION_MODE ||
            current.permissionMode ===
              (providerDefaultPermissionMode ?? DEFAULT_THREAD_PERMISSION_MODE))
        )
          setStorePermissionMode(seedThreadId, record.permission_mode);
        // Resume cursor is independent of the model pick, so seed it even
        // when the user changed the model mid-flight — otherwise a later
        // picker-triggered restart would start fresh instead of resuming.
        if (!current || current.resumeCursor == null)
          setStoreResumeCursor(
            seedThreadId,
            resumeCursorForSession(record),
          );
      }
    })();
    return () => {
      cancelled = true;
      // Release the attempt marker on teardown so StrictMode's
      // mount→unmount→remount cycle re-seeds on the real mount instead
      // of bailing on a stale marker (mirrors hydrateAttemptedRef).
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

  // Resolve the session-start timestamp for the D2 transcript marker.
  // The persisted sessions list is the only place a chat's wall-clock
  // creation time lives (ChatViewItems carry only a monotonic seq), so
  // we look the current thread up there and hand ChatTranscript the
  // parsed `created_at`. A missing workspace/thread, no matching record,
  // an unparseable timestamp, or a failed fetch all clear it back to
  // `undefined` — the marker then renders the plain divider.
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

  // Stage 6 grep-on-chat-open: when the pane mounts (or the project
  // root changes), background-check whether the workspace already
  // contains `CODEMUX_DEBUG` markers from a previous debug session.
  // The result drives the cleanup banner / exit dialog. Failures are
  // soft: we treat them as "no markers" so a missing ripgrep binary
  // can't pin the cleanup affordance on forever.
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

  // Subscribe to provider events for this thread. The handler is stable
  // across re-renders (module-level batcher, no captured state) —
  // otherwise we'd rebind the Tauri listener on every keystroke.
  //
  // Events go through the display-cadence coalescer rather than straight
  // to `applyEvent`: streaming tokens arrive far faster than frames, and
  // one store write per token means one full transcript rebuild per token.
  // Anything that is not a `content_delta` still applies synchronously —
  // see lib/agent-chat/event-batcher.ts.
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
  // Detaching from a thread (switch / unmount) has no next frame to flush
  // on, so drain whatever this thread queued before the listener goes.
  useEffect(() => {
    if (!threadId) return;
    return () => flushAgentChatEvents(threadId);
  }, [threadId]);

  // Warm-slice eviction is budget-driven and cannot see the pane tree, so
  // a mounted-but-idle transcript would otherwise be a legal victim — and
  // evicting it blanks the pane the user is looking at.
  useEffect(() => {
    if (!threadId) return;
    return registerMountedThread(threadId);
  }, [threadId]);

  // Hydrate on (re)mount when the pane attaches to a thread that
  // already has a server-side transcript.
  //
  // The provider event broadcaster is live-only (bounded channel, no replay).
  // When the user switches
  // workspaces the entire inactive workspace's pane tree unmounts
  // (workspace-main.tsx returns null for non-active workspaces), so
  // the `useAgentChatEvents` listener detaches and any provider events
  // emitted while the pane is gone are dropped on the frontend side.
  // The backend still persists transcript-affecting events to SQLite
  // via `forward_event` in `commands/agent_chat.rs`, but nothing pulled
  // that history back into the in-memory Zustand slice on remount —
  // so the user came back to a chat showing only their optimistic
  // user message with no agent reply, even though the agent had run
  // (file changes proved it).
  //
  // Resume is cursor-based (Phase 3). The slice records the highest
  // `agent_chat_messages.id` it has applied, so a remount asks for the
  // TAIL after that id and folds it in with one ordered reduction. A
  // thread that has not moved returns zero rows and costs nothing —
  // where the old code fetched the whole transcript, reduced it twice,
  // and compared rendered message counts (not a durable position, and
  // wrong in both directions at the boundaries).
  //
  // Race handling, adapted from the buffer-before-read pattern: live
  // events for this thread are HELD from just before the state read
  // until just after the merge. Overlap between the tail read and the
  // held events is expected and harmless — the store drops any event
  // whose `persisted_id` is at or below the new cursor. Applying them
  // eagerly instead would let the merge clobber them, and a gap cannot
  // be recovered the way a duplicate can.
  //
  // A cancelled hydrate DISCARDS the held events rather than applying
  // them: the cursor never advanced past them, so the next mount's tail
  // read fetches exactly those rows again.
  //
  // `hydrateAttemptedRef` is keyed by thread id so a thread switch
  // (resume → new thread id, recovery → adopted orphan thread id)
  // re-triggers hydrate, but a stable thread id within one mount only
  // hydrates once.
  const hydrateAttemptedRef = useRef<string | null>(null);
  // The thread whose first hydrate has finished. Until it matches, an empty
  // slice of a thread this pane opened (rather than started) means "not
  // loaded yet", not "new chat": the pane shows a transcript skeleton
  // instead of the landing. A locally started thread has no history to wait
  // for, and swapping its landing out would remount the focused composer.
  const [hydratedThreadId, setHydratedThreadId] = useState<string | null>(null);
  const hydrating =
    threadId != null &&
    hydratedThreadId !== threadId &&
    startupThreadRef.current !== threadId;
  useEffect(() => {
    if (!threadId) return;
    if (hydrateAttemptedRef.current === threadId) return;
    hydrateAttemptedRef.current = threadId;
    let cancelled = false;
    void hydrateThreadByCursor(threadId, provider, () => cancelled).finally(() => {
      if (!cancelled) {
        setHydratedThreadId(threadId);
        setHydrationPass((pass) => pass + 1);
      }
      // Nonempty transcripts report readiness from their visible rows, not
      // this promise: the virtualizer can still be measuring hidden content.
      if (!cancelled && !useAgentChatStore.getState().threads[threadId]?.messages.length) {
        markPaneReady("agent-chat", {
          target: paneWorkspaceId ?? undefined,
        });
      }
    });
    return () => {
      cancelled = true;
      // The hold belongs to the hydrate, which drops or releases it under
      // its own token in a `finally`. Dropping from here would have no
      // token to present — and would clobber the hold of the NEXT
      // hydrate, which a remount inside the IPC window has already taken.
      // Release the attempt marker on teardown. Without this, React
      // StrictMode's dev-only mount→unmount→remount cycle cancels the
      // first invocation's in-flight fetch and the second invocation
      // bails on the marker — so a dev build never hydrates. The
      // remount re-runs the effect with a clean slate; in production
      // (single mount) this cleanup only runs on real unmounts, where
      // the ref dies anyway.
      if (hydrateAttemptedRef.current === threadId) {
        hydrateAttemptedRef.current = null;
      }
    };
    // A web-remote reconnect re-attaches the channel (useAgentChatEvents, on
    // the same epoch and declared earlier, so its attach is registered
    // first) and re-runs this warm hydrate to fetch the rows the gap missed.
  }, [threadId, paneWorkspaceId, reconnectEpoch]);

  // Start a session only after the user interacts with this provider's chat
  // pane. Restoring an empty persisted pane during application startup must
  // not launch (and potentially leave behind) a provider child process.
  const startAttempted = useRef(false);
  /**
   * Follow the pane binding that won a start-session race.
   *
   * Every connected client reads one shared snapshot, so two of them can
   * mount the same freshly created pane while it is still unbound and both
   * try to start a session on it. The backend claims the pane before it
   * spawns anything, so the loser's provider never ran — there is nothing
   * to clean up and nothing worth toasting. Adopting the winner's thread
   * (and provider, if it differs from what this pane assumed) is exactly
   * what the `pane.thread_id` update would have done a beat later.
   */
  const adoptPaneBinding = useCallback(
    (claim: { threadId: string; provider: AgentChatProviderKind | null }) => {
      ensureThread(claim.threadId);
      commitPendingSessionDraft(claim.threadId);
      setThreadId(claim.threadId);
      if (claim.provider !== null && claim.provider !== provider) {
        setProvider(claim.provider);
      }
      // The pane is bound now, so the effect's `threadId` branch short
      // circuits ahead of any restart — but clear the marker so a genuine
      // later start (New Chat, a thread reset) isn't blocked by this race.
      startAttempted.current = false;
    },
    [ensureThread, commitPendingSessionDraft, provider],
  );
  // Tracks whether we've already attempted to recover a partial
  // materialise on this mount. Unlike `startAttempted` (which resets
  // on failure to allow a hot retry), recovery is a one-shot per
  // mount: if it fails, the draft stays in SendFailed state and the
  // user can retry by re-opening the workspace.
  const recoveryAttempted = useRef(false);
  useEffect(() => {
    if (!conversationWritable) return;
    /**
     * Finish a half-completed materialise: the draft got a workspace and a
     * pane but never a session, so adopt its orphan thread id (which already
     * holds the user's optimistic message) and start what step 3 missed.
     *
     * Shared by both entry points below, because such a draft can now reach
     * this effect two ways. Panes are born bound to the draft's thread, so
     * the usual shape is a pane already carrying `draft.threadId` with no
     * session behind it; an older unbound pane still arrives with no binding
     * at all. The work is identical — only the claim differs, and the
     * backend accepts a claim whose expected thread is the binding the pane
     * already has.
     */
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
          // The provider just ran — retire any stale failure banner
          // (no-op when nothing is bannered).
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
          // Mark the draft as promoted so subsequent mounts take the
          // existing promotedDraftThreadId branch above instead of
          // re-attempting recovery.
          markDraftPromoted(draft.draftId, {
            workspaceId: draft.workspaceId,
            paneId: draft.paneId,
            threadId: id,
          });
          // Sweep the now-promoted draft on the same 5s grace window
          // the success path uses (DraftChatSurface.tsx, preset-bar.tsx).
          const draftIdToClear = draft.draftId;
          setTimeout(() => clearDraft(draftIdToClear), 5000);
        })
        .catch((err) => {
          // Another client got to this pane first and the backend refused
          // the claim without spawning anything. Its binding is the truth:
          // adopt it instead of reporting a failure the user can't act on.
          const claim = parsePaneAlreadyBound(err);
          if (claim) {
            adoptPaneBinding(claim);
            return;
          }
          toast.error(
            `Failed to recover chat session: ${formatProviderError(err)}`,
          );
          // A start failure is a strong provider-health signal — re-probe
          // now (bypassing the TTL) so the status banner explains why.
          void useProviderHealth.getState().refresh(provider, { force: true });
          // Leave the draft in SendFailed state. The user can re-open
          // the workspace to retry, or close it and start over.
        })
        .finally(() => setStarting(false));
    };

    if (threadId) {
      ensureThread(threadId);
      commitPendingSessionDraft(threadId);
      // A bound pane is normally a live session, but materialize binds the
      // pane at create time — so a draft whose `start_session` failed leaves
      // the pane bound to `draft.threadId` with nothing running behind it.
      // That shape can only be recovered from here; the unbound branch below
      // is unreachable once the pane carries a binding.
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
    // Stage C race fix: if a promoted draft owns this workspace, it
    // already started the session under `draft.threadId`. Just adopt
    // that id — don't spin up a second session.
    if (promotedDraftThreadId) {
      ensureThread(promotedDraftThreadId);
      commitPendingSessionDraft(promotedDraftThreadId);
      setThreadId(promotedDraftThreadId);
      return;
    }
    if (!providerRuntimeIntent) return;
    // Recovery: the draft completed step 2 (workspace + pane) but
    // step 3 (start_session) or step 4 (send_turn) failed. Adopt
    // the orphan thread id (which already has the user's optimistic
    // message in its slice) and finish what materialize started.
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
    const defaultModel = defaultModelForProvider(provider);
    const startMode = providerDefaultPermissionMode;
    const startInput = {
      thread_id: localThreadId,
      cwd,
      model: provider === "acp" ? pendingAcpModel : null,
      resume_cursor: null,
      permission_mode: startMode,
      service_tier: "default",
      additional_directories: [],
      env: null,
    };
    agentChatStartSession(pane.pane_id, provider, startInput)
      .then((id) => {
        // A session that started IS the provider working: clear any
        // stale failure banner (no-op when nothing is bannered).
        void useProviderHealth.getState().noteProviderSuccess(provider);
        ensureThread(id);
        startupThreadRef.current = id;
        commitPendingSessionDraft(id);
        setThreadId(id);
        setStoreModel(id, defaultModel);
        if (startMode !== null) {
          setStorePermissionMode(id, startMode);
        }
        setSessionLaunchMode(id, startMode);
      })
      .catch((err) => {
        // Claim lost: the pane is already bound to another client's
        // thread and nothing was spawned. Follow that binding rather
        // than toasting a race the user didn't cause. `adoptPaneBinding`
        // clears `startAttempted` — the pane has a thread now, so the
        // effect's `threadId` branch takes over, and the cleared marker
        // only matters for a later deliberate start (New Chat, a reset).
        const claim = parsePaneAlreadyBound(err);
        if (claim) {
          adoptPaneBinding(claim);
          return;
        }
        toast.error(
          `Failed to start chat session: ${formatProviderError(err)}`,
        );
        // Re-probe provider health now (bypassing the TTL) so the
        // status banner explains why the session couldn't start.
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

  // A queued turn loaded into the composer for editing: the next submit
  // saves onto it instead of sending.
  const queueEditor = useQueuedTurnEditor({ threadId, provider });
  const handleSubmit = useCallback(
    (textOverride?: string, options?: { continueRun?: boolean }) => {
    // Synchronous ref check BEFORE any React state reads — closes the
    // same-tick race that the `useState` guard can't (captured closure
    // sees the pre-set snapshot when two Enter presses fire in one
    // tick). Refs mutate synchronously; the second call sees
    // `sendInFlightRef.current === true` and bails.
    if (!conversationWritable || sendInFlightRef.current) return;
    if (!threadId) return;
    // `textOverride` is the one-click "Continue run" path (issue #154):
    // it sends fixed text through this same machinery so the optimistic
    // bubble, rollback, and backend auto-resume all behave identically to
    // a manual send. A string is only ever passed by `handleContinueRun`;
    // the Composer always calls `onSubmit()` with no args.
    //
    // `continueRun` is the recovery send: it must NOT consume the composer.
    // The user may be mid-way through typing their next message with staged
    // attachments; resuming a dead run should leave that draft + its chips
    // untouched and send a plain "Continue" with no images.
    const isContinue = options?.continueRun === true;
      if (queueEditor.editingId && !isContinue && typeof textOverride !== "string") {
        void queueEditor.save(draft);
        return;
      }
      const originalDraft = (typeof textOverride === "string" ? textOverride : draft).trim();
      const delivery = parseMessageDelivery(originalDraft);
      const rawText = delivery.text;
      if (!rawText) return;
      // `/btw <question>` asks a read-only fork of this chat's session in
      // the Side chat pane. Nothing reaches the main thread: no bubble, no
      // turn, and the running turn keeps going.
      // Side chats take text only; refuse attachments rather than drop them.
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
      // `/workflow <goal>` starts a CodeMux workflow beside the chat instead
      // of a provider turn; it launches below, once attachments resolve.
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
    // Snapshot the pre-append interrupted state + composer draft so a failed
    // send can restore both (the optimistic append clears `interrupted` and
    // the store's `appendUserMessage` resets `inputDraft`).
    const preSendInterrupted =
      useAgentChatStore.getState().threads[threadId]?.interrupted ?? false;
    const composerDraft = draft;
    const plan = planSubmit({ rawText, provider, effort });
    sendInFlightRef.current = true;
    localSendFocusRef.current = true;
    setIsSending(true);
    void (async () => {
      // Stage 7 — re-fetch any GitHub-kind chip whose detail is older
      // than STALE_ATTACHMENT_THRESHOLD_MS so the agent sees fresh
      // state (closed → reopened, new comments, label flips). Files
      // are read fresh by the agent itself via the Read tool, so they
      // don't need this. Failures here are non-fatal: we log and
      // proceed with the stale resolved content rather than abort the
      // turn — better to send something than to hard-block on a flaky
      // gh call.
      try {
        // A Continue send carries no attachments, so skip the stale refresh.
        const preStale = isContinue
          ? undefined
          : useAgentChatStore.getState().threads[threadId];
        const staleList = (preStale?.stagedAttachments ?? []).filter((a) => {
          // A source conversation may still be active in another tab, so
          // always rematerialise its handoff immediately before send. This
          // also closes the pick-then-immediate-Enter race: the submit waits
          // for its own authoritative read instead of silently omitting a
          // chip whose attach-time read is still in flight.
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
      // Mode wrappers (Stage 4 onward) live SDK-side only — the
      // transcript stores the unwrapped (ultrathink-only) text so users
      // see what they typed, not the framing we layered on top.
      // Parse `/skill-name` tokens out of the raw text and resolve their
      // bodies against the skills registry. Unmatched tokens (typos, or
      // skills not in the registry) silently pass through as plain prose.
      const skillSelection = resolveSkillSelection(
        rawText,
        skillsForProvider(skillsRegistry, provider),
        selectProviderCommands(provider, cwd, threadId)(useProviderCommandsStore.getState()).commands,
      );
      // Snapshot staged attachments AT submit time so the block we
      // inject reflects exactly what the user has staged. Reading from
      // the live store via getState() avoids stale closure bugs if a
      // chip resolved between the last render and Enter. Step 8 Stage
      // 2.1 — filter to attachments whose `@<basename>` token still
      // appears in the textarea (`rawText`); deleting a token excludes
      // its file from the prompt without an explicit chip-removal.
      const liveSlice = useAgentChatStore.getState().threads[threadId];
      // A Continue send never carries attachments or images: it leaves the
      // user's staged chips intact for their real next message and sends plain
      // "Continue". An empty list makes every downstream builder a no-op.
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
      // Images travel as native multimodal content blocks at the SDK
      // layer, NOT inside the text body. They were staged to disk at
      // attach time (`agent_chat_stage_image`), so the turn carries only
      // `{ path, media_type }` references — the raw bytes never marshal
      // across IPC as a JSON `number[]` (the multi-minute first-send
      // stall). The `data:` URLs for the optimistic bubble are built from
      // the still-in-memory bytes so the thumbnail shows immediately.
      const imageDisplaySources = buildImageDisplaySources(liveAttachments);
      const sdkText = applyAllPrefixes(
        skillSelection.text,
        mode,
        provider === "acp" ? null : effort,
        null,
        attachmentBlock,
        selectProviderCommands(provider, cwd, threadId)(useProviderCommandsStore.getState()).commands,
      );
      // Optimistic append carries a client nonce so a `turn_queued`
      // event can reconcile THIS exact bubble (grey it out) instead of
      // duplicating it, and so an outright RPC failure can roll it back
      // (fixes the pre-queue orphan-bubble bug).
      const clientNonce = randomUUID();
        appendUserMessage(
          threadId,
          plan.text,
          clientNonce,
          imageDisplaySources,
        );
      // Same batch as the optimistic append, naming that exact bubble: the
      // transcript parks it near the top and reserves the space the answer
      // streams into, then follows until the reader deliberately leaves.
      // Covers every composer path through here — text, images, and the
      // one-click "Continue run".
      requestSendAnchor(clientNonce);
      if (isContinue) {
        // Preserve the composer: `appendUserMessage` reset `inputDraft` to ""
        // as a side effect, so restore the user's in-progress text. Staged
        // chips are left untouched (no `clearStagedAttachments` below).
        setInputDraft(threadId, composerDraft);
      }
      // Images stage at attach time, so normally already done; await only
      // stragglers (paste-then-Enter). Re-read fresh store state afterward
      // because staging patches land on new attachment objects the
      // submit-time snapshot doesn't reflect.
      const imageIds = imageAttachmentIds(liveAttachments);
      if (imageIds.length > 0) await awaitImageStaging(imageIds);
      const freshAttachments = isContinue
        ? []
          : (useAgentChatStore.getState().threads[threadId]
              ?.stagedAttachments ?? []);
      const unstaged = unstagedImageAttachments(freshAttachments);
      if (unstaged.length > 0) {
        // A staged image never landed (upload failed). The raw-bytes
        // fallback is gone, so block the send rather than silently drop
        // the image: roll the optimistic bubble back, restore the
        // composer, and leave the chip (with its error) for the user.
        removeUserMessageByNonce(threadId, clientNonce, preSendInterrupted);
        // The anchored row is gone, so its reserved response space must go
        // with it — otherwise a failed image send leaves phantom end space.
        clearSendAnchor(clientNonce);
        // Merge: the composer stays editable during the send, so anything
        // typed meanwhile must survive the restore.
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
        delivery: delivery.delivery,
        text: sdkText,
        display_text: rawText,
        skill_ids: skillSelection.skillIds,
        skill_text: skillSelection.text,
        include_plugins: useSkillsStore.getState().includePlugins,
        images: imageRefs,
        model_override: null,
        effort_override: plan.effortOverride,
        permission_mode_override: codexTurnPermissionOverride(
          provider,
          mode,
          permissionMode,
        ),
        client_nonce: clientNonce,
      };
      try {
        // Backend is authoritative: if a turn was already in flight the
        // send is QUEUED (result.queued_id set) rather than rejected. In
        // that case the `turn_queued` event greys the optimistic bubble;
        // we do nothing extra here. An immediate start keeps the bubble
        // as a normal user message.
        setImportResumeFailure(null);
        const result = await agentChatSendTurn(provider, input);
        if (!isContinue) {
          // Remove only the submitted snapshot. Attachments added while the
          // provider acknowledges this message belong to the next draft.
          for (const attachment of freshAttachments) {
            useAgentChatStore.getState().removeStagedAttachment(threadId, attachment.id);
          }
        }
        if (result?.queued_id) {
          // Hermes can queue behind another chat in its profile. This chat
          // has no Running event yet, so the optimistic flag must settle now.
          sendInFlightRef.current = false;
          setIsSending(false);
          // A queued turn waits in the queue list, not the transcript.
          clearSendAnchor(clientNonce);
        }
        if (result.steered) toast.success("Guidance accepted", { description: "The agent will use it at its next safe opportunity." });
        // The turn was accepted, so the provider runtime is alive and
        // authenticated — retire a stale failure banner instead of
        // leaving it up until the next failed send.
        void useProviderHealth.getState().noteProviderSuccess(provider);
      } catch (err) {
        // Genuine failure — roll back the optimistic bubble so no orphan
        // is left. `restoreInterrupted` re-arms the "Run interrupted"
        // divider + Continue chip when the failed send was itself a resume
        // of an interrupted thread (the optimistic append cleared the flag),
        // so one failed click never strands the run with no recovery
        // affordance.
        removeUserMessageByNonce(threadId, clientNonce, preSendInterrupted);
        // Same rollback discipline as the failed-image path above: the
        // anchor dies with the bubble it pointed at.
        clearSendAnchor(clientNonce);
        // Restore the composer text so the user doesn't lose it, merged
        // with anything typed while the send was in flight. A Continue
        // send never owned the draft (it preserved the user's own in-progress
        // text above), so leave that intact rather than stamping "Continue".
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

  /** One-click "Continue run" (issue #154): resume an interrupted run by
   *  sending the fixed text "Continue" through the normal send path — the
   *  same thing users type manually today. Routing through
   *  `agentChatSendTurn` means the backend's `ensure_live_session` choke
   *  point transparently rebuilds the dead session with the resume cursor.
   *  Appending the optimistic bubble clears the interrupted flag. */
  const handleContinueRun = useCallback(() => {
    handleSubmit("Continue", { continueRun: true });
  }, [handleSubmit]);

  /** Step 8 Stage 2 — orchestrates the chip lifecycle when the user
   *  picks a file from the `@` mention popup. The Composer has
   *  already stripped the `@<query>` token from the textarea by the
   *  time this fires, so we just stage the chip with isLoading=true,
   *  fire `read_file_for_attachment`, then patch the chip with the
   *  resolved content (or an error indicator if the read failed). */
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

  /** Step 8 Stage 3 — folder counterpart to handleAttachFile.
   *  Stages with isLoading=true, fires read_folder_for_attachment
   *  with depth 2 (research-locked), then patches the chip with the
   *  rendered tree. */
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

  /** Step 8 Stage 4 — issue counterpart. Stages with isLoading=true,
   *  fires the cached detail fetch, then patches the chip with the
   *  fully resolved body + metadata (state, fetchedAt). Errors render
   *  the chip muted with the error string in the tooltip. */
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
          // Fall back to the workspace cwd when project_root isn't on
          // hand; backend `_by_path` accepts either as long as it's a
          // git checkout the user has gh access to.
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

  /** Step 8 Stage 5 — PR counterpart. Fetches detail + name-only
   *  diff in parallel; resolves the chip with both. The diff is
   *  capped at 100 KB on the Rust side so the prompt budget stays
   *  bounded even for monorepo migrations. */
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
          // Detail + name-only diff fetched concurrently — both are
          // path-cached separately so a re-pick of the same PR
          // returns from cache after the first call.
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

  /** Step 8 Stage 7 — flip the `expandFullDiff` flag on a staged PR
   *  attachment and re-resolve its content with the matching diff
   *  shape. The chip's expand affordance calls this; the resolved
   *  body the agent sees swaps from `### Files changed (N)` to
   *  `### Diff (full)` (or vice-versa). The detail fetch is cached
   *  on the Rust side so the second call after a toggle is cheap;
   *  the diff fetch with `full=true` is uncached but capped at 100KB. */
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

  /** Step 8 Stage 6 — image attachment. Validates the MIME against
   *  the allowlist (png/jpeg/webp/gif), stages a chip with
   *  isLoading=true, then resolves with the decoded bytes. The
   *  resolved bytes are kept in-memory only (`resolvedImage` is
   *  excluded from persistence) so a session restart re-prompts the
   *  user to re-paste. */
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
      // Stage 7 — animated GIFs are silently rejected by Anthropic's
      // image API. Detect at attach time so the user sees a clear
      // toast instead of an opaque 400 at send time. Static GIFs
      // (single frame) pass through unchanged.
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
        // Stage the bytes to disk NOW (off the send path) so the first
        // send doesn't marshal them across IPC. Patches the chip with
        // `stagedImage` when it lands, or a chip error if it fails.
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

  const handleConfirmTurnRevert = useCallback(async () => {
    if (!threadId || !revertTarget || revertingTurnIndex !== null) return;
    const target = revertTarget;
    setRevertingTurnIndex(target.turn_index);
    try {
      // Captured first: the revert deletes the images only this turn used.
      const revertedMessage = findRevertedUserMessage(
        useAgentChatStore.getState().threads[threadId]?.messages ?? [],
        target.client_nonce,
      );
      const prompt = revertedMessage
        ? await captureRevertedPrompt(revertedMessage)
        : null;
      await agentChatRevertTurnCheckpoint(threadId, target.turn_index);
      // The revert has landed: a failed transcript refresh must not report it
      // as failed or skip the prompt hand-back and the undo below.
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
      // The usual reason to revert is to rephrase, so the prompt comes back
      // ready to edit rather than vanishing with the turn.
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
          ? `Prompt restored to the composer; ${prompt.missingImages} image${prompt.missingImages === 1 ? "" : "s"} could not be restored.`
          : "Prompt restored to the composer."
        : "Workspace and conversation rewound.";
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

  // Stop is turn-scoped, not conversation-scoped. Every provider recovers
  // its query/stream after an interrupt, and a dead provider process is
  // rebuilt by the backend on the next send. Keep the durable CodeMux thread
  // id untouched here: minting another id made an ordinary Stop look like a
  // new conversation whenever the in-memory resume cursor was missing.
  const handleStop = useCallback(() => {
    if (!threadId) return;
    // Stop and restart must stay mutually exclusive in both directions:
    // the ref is what every restart path checks, and it flips
    // synchronously so a restart queued in the same tick cannot slip in
    // and clear `restarting` while the teardown is still running.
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
        // The interrupt found no live session to stop, so NO settlement
        // event is coming — and without one the pane is trapped:
        // `streaming` stays true, which hides the Continue chip and keeps
        // re-rendering a Stop button that can never do anything. Stop has
        // to be an escape hatch there.
        //
        // `ready` is exactly the event a provider sends when it stops
        // during a background wait: the reducer clears `streaming` and
        // folds an interim turn boundary, so a run that had yielded on
        // delegated work settles the same way it would have live.
        if (!reachedLiveSession) {
          useAgentChatStore.getState().applyEvent(threadId, {
            type: "session_state_changed",
            thread_id: threadId,
            status: { status: "ready" },
          });
        }
      } catch (err) {
        // Deliberately NO local settle here. A rejection is a gating or
        // teardown failure — a registry miss, a session that would not shut
        // down — and none of those prove the turn stopped; the provider may
        // still be streaming into this transcript. (A provider that fails or
        // ignores the interrupt is torn down by the backend, which then
        // answers `false` above.) Settling on
        // one clears `streaming` for good (only a fresh `running` re-arms
        // it), leaving text arriving under no spinner and no Stop button.
        // "Nothing was running" is reported as `false` above instead, which
        // is the only answer that means it.
        toast.error(`Failed to stop turn: ${err}`);
      } finally {
        restartInFlightRef.current = false;
        setRestarting(false);
        // The provider's interrupted settlement clears the durable turn state;
        // release the pane-local guard even if that event is still in flight.
        sendInFlightRef.current = false;
        setIsSending(false);
      }
    })();
  }, [
    threadId,
    provider,
    restarting,
  ]);

  // Follow-up queueing: cancel a queued (not-yet-dispatched) turn. The
  // backend emits `queued_turn_cancelled`, which the reducer uses to
  // remove the greyed bubble — so we don't optimistically remove here.
  // The store puts the cancelled text back into the composer draft when
  // that event arrives (whatever caused it), so nothing is restored here:
  // an id that already dispatched emits no event and is not resurrected.
  const handleCancelQueued = useCallback(
    (queuedId: string) => {
      if (!threadId) return;
      // A saved turn (restored after a restart) is held by Codemux, not the provider.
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

  // Promote a queued message using the chosen delivery mode. Provider
  // acknowledgement drives the bubble update; failures leave it queued.
  const handleSendQueuedNow = useCallback(
    (queuedId: string, delivery: "interrupt" | "steer" = "interrupt") => {
      if (!threadId) return;
      // Dispatching a queued turn is a send, so it gets the same navigation
      // intent as a composer submission — anchored on the bubble that is
      // about to become the live turn. The bubble already exists (it was
      // appended optimistically when queued), so its `clientNonce` is
      // already the right identity; a bubble without one (hydrated from
      // disk) simply gets no anchor and keeps plain tail following.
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
        // Unlike a composer send there is no bubble to roll back — the
        // queued turn stays queued — so without this the list would sit
        // anchored on a turn that is never going to stream, holding blank
        // reserved space open beneath it.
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

  /**
   * Shared silent-restart helper for settings a provider genuinely binds at
   * session creation. Permission-mode, effort, and context-window trigger
   * this flow on Claude: stop the
   * current provider process, then rebuild it under the SAME durable
   * CodeMux thread id with the updated launch params. The resume cursor
   * carries provider-native state when available; the stable thread id
   * keeps the visible transcript authoritative even if native resume
   * ultimately has to fall back.
   *
   * Declared above the mode handlers so `removeMode` can use
   * it for the silent-restart restore path (the SDK rejects live
   * `setPermissionMode("bypassPermissions")` even when the launch
   * carried `--dangerously-skip-permissions`).
   */
  const restartSessionWith = useCallback(
    (updates: {
      permissionMode?: string;
      effort?: string | null;
      contextWindow?: string | null;
      model?: string | null;
      /** Drop provider-native continuity. Required when Grok reports that
       * the chosen model belongs to an incompatible agent family. */
      freshSession?: boolean;
      /** Restore optimistic picker state if rebuilding the provider fails. */
      onFailure?: () => void;
    }) => {
      // Every bail-out has to roll back the caller's optimistic picker
      // state, otherwise the UI keeps showing a selection the native
      // session never received.
      if (!threadId) {
        updates.onFailure?.();
        return;
      }
      const currentSlice = useAgentChatStore.getState().threads[threadId];
      if (!currentSlice) {
        updates.onFailure?.();
        return;
      }
      // `restartInFlightRef` also covers an in-flight Stop, so a restart
      // can never interleave with a teardown.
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
          // We stopped this pane's own session a moment ago, so name the
          // thread it is bound to: the backend's claim check accepts the
          // owner re-starting it and still refuses a rival client.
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
            // The stop reset OpenCode to its build agent; keep the pill honest.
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
        // Grok's private exit-plan request is itself the blocking gate.
        // The Rust ACP adapter maps this to the provider's flat
        // `outcome: approved` response, so no synthetic follow-up turn or
        // permission-mode mutation is needed.
        await handleRespond(requestId, { decision: "allow" }, true);
        return;
      }
      if (provider === "cursor") {
        // Cursor's documented create_plan extension is a blocking RPC.
        // Resolve that request directly; no synthetic follow-up turn is
        // needed — answering it is what lets the session implement.
        await handleRespond(requestId, { decision: "allow" }, true);
        // …but "implement it" and "read-only Plan pill" cannot both be
        // true. Leaving the slice in plan mode kept the composer locked
        // while Cursor edited files. Restore the mode the user had before
        // the pill; Cursor applies it to the live session, no restart.
        const currentSlice = useAgentChatStore.getState().threads[threadId];
        if (!currentSlice) return;
        if (currentSlice.mode !== "plan" && currentSlice.permissionMode !== "plan") {
          return;
        }
        // The stashed prior mode can be foreign — a thread handed over
        // from another provider carries that provider's vocabulary, and
        // Cursor's adapter rejects anything outside its own table. Run it
        // through the same compat check the capabilities effect uses so
        // the restore target is always a mode this provider advertises.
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
        // Apply live FIRST. Clearing the pill on a call that then fails
        // would leave the composer unlocked while the session was still
        // read-only — the exact desync this branch exists to prevent.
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
      // Collapse the plan card locally. The sidecar denied+interrupted
      // the ExitPlanMode tool before emitting the request, so no
      // `request-resolved` event will ever arrive — without this the
      // card stays on its pending affordances and pins the transcript
      // tail in a "user must act" state that suppresses the thinking
      // indicator during the synthetic turn that follows.
      markRequestResolved(threadId, requestId, { decision: "allow" });
      try {
        await agentChatSetPermissionMode(provider, threadId, "default");
        setStorePermissionMode(threadId, "default");
        setSessionLaunchMode(threadId, "default");
        // Stage 3: accepting a plan also clears the Plan pill so the
        // picker reappears and the composer returns to normal. The
        // stashed priorPermissionMode is discarded — the user explicitly
        // opted into `default` by accepting.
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

  // Plan-reject: send a new user turn carrying the feedback (or a
  // generic revise prompt when empty). The ExitPlanMode canUseTool
  // was already denied + interrupted by the sidecar before this
  // card rendered, so there is no approval to resolve here — just a
  // fresh turn that lands on the still-open plan-mode session.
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
      // Same reasoning as handleAcceptPlan: no sidecar round-trip, so
      // collapse the card locally before firing the follow-up turn.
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

  // Composer-level mode pill activation. Plan and Ask both flip the
  // live session to `permission_mode: "plan"` via `setPermissionMode`
  // (no restart per Research 1) — Plan because the SDK enforces the
  // read-only contract via the picker semantics, Ask because we want
  // the same SDK-level write enforcement under the hood (the per-turn
  // prompt wrapper handled in `applyAllPrefixes` tells the model to
  // answer conversationally instead of calling ExitPlanMode). The
  // prior picker value is stashed so toggle-off can restore it.
  // Debug doesn't override permission_mode — it's prompt-wrapper-only
  // enforcement, so the slice flip is the entire activation.
  /** Turn the Plan or Ask pill off and put the session back in the mode the
   *  pill was turned on from. Resolves false, leaving the pill on, when the
   *  provider refuses. Shared by the pill's remove button and by moving from
   *  Plan or Ask to Debug, which must not leave the session read-only. */
  const leavePlanPill = useCallback(async (): Promise<boolean> => {
    if (!threadId) return false;
    const currentSlice = useAgentChatStore.getState().threads[threadId];
    if (!currentSlice) return false;
    if (provider === "codex") {
      // The session never left its mode; the next send runs without Plan.
      setStoreMode(threadId, "default");
      return true;
    }
    const restore =
      currentSlice.modePriorPermissionMode ??
      providerDefaultPermissionMode ??
      DEFAULT_THREAD_PERMISSION_MODE;
    if (provider === "opencode") {
      // OpenCode switches back to its build agent live; a restart would
      // interrupt work and drop queued turns.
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
    // Snap the slice for immediate UI feedback (picker reappears,
    // pill drops). The restart sets sessionLaunchMode itself.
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
      if (provider === "grok" && (newMode === "plan" || newMode === "ask")) {
        toast.error("Grok does not expose a client-controlled read-only mode.");
        return;
      }
      const currentSlice = useAgentChatStore.getState().threads[threadId];
      if (!currentSlice) return;
      if (currentSlice.mode === newMode) return;
      const inPlan = currentSlice.mode === "plan" || currentSlice.mode === "ask";
      if (inPlan && (newMode === "plan" || newMode === "ask")) {
        // Plan and Ask share the session's read-only mode: only the pill
        // changes, and the mode to restore stays the one Plan came from.
        setStoreMode(threadId, newMode);
        return;
      }
      if (provider === "codex" && (newMode === "plan" || newMode === "ask")) {
        // Codex plans per turn: each send carries the pill (see the send
        // path), so its session and permission mode stay as they are.
        setStoreMode(threadId, newMode);
        return;
      }
      if (newMode === "plan" || newMode === "ask") {
        const priorMode = currentSlice.permissionMode;
        try {
          await agentChatSetPermissionMode(provider, threadId, "plan");
        } catch (err) {
          const label = newMode === "plan" ? "Plan" : "Ask";
          toast.error(`Failed to activate ${label} mode: ${err}`);
          return;
        }
        setStoreModePriorPermissionMode(threadId, priorMode);
        setStorePermissionMode(threadId, "plan");
        setSessionLaunchMode(threadId, "plan");
        setStoreMode(threadId, newMode);
        // The Plan/Ask pill is a TRANSIENT, session-live override that
        // lives only in the in-memory slice (`mode` +
        // `modePriorPermissionMode`) — neither is persisted. But
        // `agent_chat_set_permission_mode` just wrote "plan" to the DB
        // row, so a restart would auto-resume a read-only "plan" session
        // with the pill gone and the prior mode unrecoverable. Re-persist
        // the user's DURABLE permission choice so the DB reflects the
        // real per-thread mode and a restart resumes in it (pill off),
        // instead of a stale, pill-less read-only lock.
        agentChatUpdateSessionConfig(threadId, {
          permission_mode: priorMode,
        }).catch((err) => {
          console.warn(
            "[agent-chat] failed to re-persist durable permission mode",
            err,
          );
        });
      } else {
        // Debug edits code, so Plan or Ask is left before it turns on.
        if (inPlan && !(await leavePlanPill())) return;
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

  /** Synthetic cleanup turn. Switches the slice off Debug first so
   *  the wrapper doesn't re-instruct the model to add markers, then
   *  asks the model to grep+remove every CODEMUX_DEBUG line and any
   *  scaffolding that supported them.
   *
   *  Optimistic-clear caveat: `hasDebugActivity` flips to false the
   *  moment `agentChatSendTurn` resolves (which is RPC-accept, not
   *  turn-completion). If Claude leaves stragglers, the banner
   *  disappears even though markers remain. The next mount-effect
   *  re-grep on chat-open reconciles this — so the stale state is
   *  bounded to the current pane lifetime.
   *
   *  Deferred: a post-`turn_completed` verification grep would close
   *  this gap inside the current session. Wiring it requires a
   *  one-shot listener tied to the turn id returned from
   *  `agentChatSendTurn` (events flow through `useAgentChatEvents`
   *  → `applyEvent`; nothing currently subscribes per-turn). The
   *  marginal value is low — Claude's cleanup is reliable in
   *  practice and the user can always click Clean up again — so
   *  this stays out of Stage 6. */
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
        // Cleanup edits files, so it never runs in a Codex Plan turn.
        permission_mode_override: codexTurnPermissionOverride(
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

  /** Open the exit-confirmation dialog and resolve with the user's
   *  pick. Caller awaits the choice and dispatches accordingly. The
   *  dialog itself unmounts the moment a choice resolves. */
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

  // Composer-level mode pill removal. Plan and Ask both restore the
  // stashed prior `permissionMode` via a silent session restart
  // rather than the live `setPermissionMode` setter — the SDK only
  // honours `--dangerously-skip-permissions` at launch time, so a
  // live switch BACK to `bypassPermissions` is rejected even though
  // the session was originally launched with the flag. Restarting
  // with the prior mode in launch params re-applies the flag
  // correctly. Transcript + pickers carry across via
  // `migrateThreadId`. Debug pops the cleanup-or-leave dialog when
  // markers exist; otherwise it just flips the slice back to default.
  // Missing prior falls back to the provider's default mode so the
  // session is never left in an orphan state.
  const removeMode = useCallback(async () => {
    if (!threadId) return;
    if (grokConfigurationBusy || restartInFlightRef.current) return;
    const currentSlice = useAgentChatStore.getState().threads[threadId];
    if (!currentSlice) return;
    if (currentSlice.mode === "plan" || currentSlice.mode === "ask") {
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
        // "leave" — fall through to the default pill-drop below.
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

  // A mode change can wait on the provider; a second Shift+Tab meanwhile
  // would apply a stale change after it. Ignore presses until it settles.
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

  // Design G: mirror every picker change into the persisted session
  // row so the user's choice survives an app restart even when no live
  // session exists (the backend `set_model` / `set_permission_mode`
  // paths persist too, but the effort / context-window pickers restart
  // the session rather than calling a setter, and a mode already live
  // on the session early-returns before any restart). Fire-and-forget:
  // the DB write is best-effort and a failure only costs the
  // restart-time restore of one field, so we log at console level
  // rather than toasting.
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
        // A slower failed request must not undo a newer picker choice.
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
      // Compatibility rule — use a pure planner so the decision is
      // testable in isolation (see `planModelChange`). Reads from the
      // fallback capability snapshot so the reset is correct even
      // while live data is still loading.
      const nextModel = capabilities?.models.find((m) => m.id === next) ?? null;
      const plan = planModelChange({
        newModel: nextModel,
        currentEffort: effort,
        currentContextWindow: contextWindow,
        currentServiceTier: serviceTier,
      });
      // Fold the model change and any compat-driven effort/context
      // resets into a single persisted patch so a restart doesn't
      // restore a stale effort that the new model no longer supports.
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
          // This request may have failed after a newer picker choice was
          // already accepted. Never rebuild the native session around the
          // stale model in that case.
          if (useAgentChatStore.getState().threads[threadId]?.model !== next) {
            return;
          }
          // Grok locks the underlying agent family after the first turn.
          // Keep the durable Codemux transcript, but create a fresh native
          // Grok session so the newly selected family can start cleanly.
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
      // Delegate the decision to `planPermissionModeChange` — it
      // checks the mode is valid for the active provider and reads
      // `permission_granularity` from capabilities to decide whether
      // to restart. Returns null for unknown modes.
      const plan = planPermissionModeChange({
        nextMode: next,
        capabilities,
      });
      if (!plan) return;
      setStorePermissionMode(threadId, plan.setPermissionMode);
      // Persist the mode BEFORE the early return below: when the mode
      // is already live we skip the restart, so the DB write is the
      // only thing that carries this choice across a restart.
      persistSessionConfig({ permission_mode: plan.setPermissionMode });
      // Skip the restart when the same mode is already live on the
      // current session — avoids a no-op session teardown.
      if (currentSlice.sessionLaunchMode === plan.setPermissionMode) return;
      if (plan.restart) {
        restartSessionWith({ permissionMode: plan.setPermissionMode });
        return;
      }
      // PerTurn providers accept the mode on the running session. This
      // has to happen explicitly: no send path forwards the stored mode
      // as `permission_mode_override`, so without this call the picker
      // would show "Ask first" while the session kept full access.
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

  /**
   * Effort change — delegates the decision to `planEffortChange` so
   * the three-branch logic (ultrathink prepend / strip-and-set / plain
   * set) can be unit-tested in isolation. This handler is pure
   * action-dispatch.
   */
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
      // Claude encodes context into the model id; Cursor exposes context as
      // an ACP session config option. Both must be applied before the next
      // turn, so rebuild the resumable provider session with the new value.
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
      // Codex carries the service tier on `turn/start`; Cursor exposes a live
      // ACP Fast config option. Neither requires replacing the conversation.
      agentChatSetServiceTier(provider, threadId, next)
        // Reflect the tier only after the provider accepts it. Keep requests
        // for this thread sequential so an older result cannot win a race.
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

  // Capability payloads can change between app launches. If a persisted
  // tier choice is no longer valid for the resolved model, resolve it
  // against the current catalog instead of keeping a hidden premium-tier override alive.
  useEffect(() => {
    if (conversationWritable && activeModel && resolveServiceTier(activeModel, serviceTier) !== serviceTier) {
      handleServiceTierChange(resolveServiceTier(activeModel, serviceTier));
    }
  }, [conversationWritable, serviceTier, activeModel, handleServiceTierChange]);

  // Grok's installed CLI owns this catalogue and the store refreshes it while
  // Codemux is running. Reconcile removals as well as additions: a retired
  // model or effort must not remain hidden in persisted state and then be sent
  // back to the next turn.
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
      // Record before the optimistic write. If the native setter rejects and
      // rolls back, the rerender must not reapply a value the live session
      // never accepted.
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
        // Grok applies the model catalogue's current default effort when
        // session/set_model omits _meta.reasoningEffort. Re-selecting the
        // unchanged model therefore clears a retired effort immediately,
        // including for turns that were queued before this catalogue refresh.
        agentChatSetModel("grok", threadId, model).catch((err) => {
          // Keep the UI/DB truthful when the live native session rejected the
          // reconciliation. The attempt key prevents a failing CLI from
          // causing an effect retry loop on every render.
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
      // A model pick inside the current provider is the cheap live setter.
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
          // The backend holds the thread still, stops the old provider,
          // starts this one fresh on the same thread and hands it the
          // conversation so far (`commands::provider_switch`).
          const startedThreadId = await agentChatSwitchProvider(
            pane.pane_id,
            { provider: oldProvider, utilitySelection: utilitySelectionFromStores() },
            nextProvider,
            {
              thread_id: oldThreadId,
              cwd,
              model: nextModel,
              // Provider-native cursors are not portable.
              resume_cursor: null,
              permission_mode: nextLaunchMode,
              effort: defaults.effort,
              context_window: defaults.contextWindow,
              // Speed tiers are provider/model-scoped: never carry a Fast
              // selection across a provider switch.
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
          // Provider-specific transient modes cannot safely cross adapters.
          setStoreMode(targetThreadId, "default");
          setStoreModePriorPermissionMode(targetThreadId, null);
        } catch (switchError) {
          const refusal = switchRefusal(switchError);
          if (refusal !== null) {
            // Nothing changed: the old provider is still running.
            toast.error("Can't switch providers yet", { description: refusal });
            return;
          }
          if (oldProvider === "opencode") {
            // The stop reset OpenCode to its build agent; keep the pill honest.
            setStoreMode(oldThreadId, "default");
            setStoreModePriorPermissionMode(oldThreadId, null);
          }
          // The old DB row and pane binding are unchanged until the new
          // provider starts successfully. Best-effort rebuild the stopped
          // adapter so a failed switch leaves the existing chat usable.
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
  // A fresh pane parks on the runtime-intent gate until the user touches
  // it (see the start-session effect). Nothing is starting yet, so the
  // composer must not claim it is.
  const sessionAwaitingIntent =
    threadId == null &&
    !starting &&
    (!providerRuntimeIntent || (provider === "acp" && !pendingAcpAgentId)) &&
    promotedDraftThreadId == null;

  // ── Thread Scope (new-thread empty state) ──
  //
  // This pane is bound to a REAL workspace, which owns exactly one
  // project root and one checkout (`cwd` / `worktree_path`), shared by
  // every tab and pane inside it. Nothing about a thread's scope is
  // therefore choosable here, so the row below the composer is the
  // read-only Context Row from the FIRST render — no interactive
  // `ThreadScopeRow`, which now serves `DraftChatSurface` alone.
  //
  // Both retired controls had the same defect: they looked like
  // per-thread settings and were actually app-wide relocations.
  // "New worktree" created a SECOND workspace off the parent repo
  // mid-send and moved the user into it (re-asking on every extra chat
  // tab, including tabs of an already worktree-backed workspace); the
  // location picker activated another project's workspace, abandoning
  // whatever the user had typed here. Creating worktrees belongs to
  // surfaces honest about creating a workspace (`DraftChatSurface`, the
  // sidebar worktree flow); switching project/workspace belongs to the
  // sidebar.

  // Zone 1 — nothing renders above the composer anymore: scope lives
  // BELOW it (`belowComposerSlot`). `undefined` (no resolvable project
  // root) keeps the Composer's default cwd label as before.
  const zone1Override = workspaceProjectRoot ? null : undefined;

  // Context Row under a new chat's composer: where the first message
  // runs, plus the branch's PR. It leaves once the chat starts; from then
  // on the title bar's Workspace details card carries the workspace state
  // and the pickers stay in the composer's controls row.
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
      // Mirror `handleSubmit`'s bail-outs BEFORE naming, in the same
      // order, so the namer fires exactly when a turn does. The
      // `sendInFlightRef` check matters most: `messages.length === 0`
      // (which selects this handler) only flips once the optimistic
      // bubble lands, so two Enter presses in one tick would otherwise
      // both reach here and race two utility-model calls into two
      // renames — the second landing before the first's title reached
      // the store, so the late guard couldn't stop it either.
      if (sendInFlightRef.current) return;
      if (!threadId) return;
      // Same text resolution as `handleSubmit`, so the name is derived
      // from the message actually sent.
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

  // Intercept ONLY the empty-thread first send; everything else stays on
  // the unmodified `handleSubmit` path. This pane always sends into its
  // own checkout (the per-thread "New worktree" control was removed —
  // see the Thread Scope note above), so the first send just names the
  // workspace it is already in.
  const composerOnSubmit =
    messages.length === 0 && !isHomeWorkspace && workspaceProjectRoot !== null
      ? handleCurrentCheckoutFirstSubmit
      : handleSubmit;

  // Legacy callbacks render their question above the composer. Honor a
  // delegated question link before falling back to the first open request.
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

  // "Skip · answer in chat": decline the prompt with a note the agent can
  // act on, then hand the keyboard to the composer for the real answer.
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
        // Remount when the pending request_id changes so per-question
        // state (picks / free-text / current index) resets for a new
        // prompt instead of leaking from the previous one.
        key={pendingUserInput.request_id}
        item={pendingUserInput}
        panelRef={pendingInputRef}
        onSubmit={handleSubmitUserInput}
        onSkip={handleSkipUserInput}
      />
    ) : null;

  // ── Composer strip ──
  // One strip above the pill for everything pending: session error,
  // monitoring, delegated tasks, running / just-finished subagents, queued
  // follow-ups. The strip picks the lead occupant; these only describe what
  // exists.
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
  // Usage-limit row: the provider stopped the run on a plan limit. The
  // backend owns the resume text (`/goal resume` on goal threads) and the
  // schedule; this row only shows it and asks for it.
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
  // While the usage row stands, it is the only resume affordance: the
  // Continue chip and an interrupted goal's own Resume both stand down.
  const resumableInterrupted = interrupted && usageLimit === null;
  // Goal row: the thread's standing `/goal`, recorded by the reducer from the
  // user's own turn. It goes amber only when the run was cut off mid-turn —
  // the same signal as the transcript's "Run interrupted" divider.
  const storedGoal = useAgentChatStore((s) =>
    threadId ? (s.threads[threadId]?.goal ?? null) : null,
  );
  const providerCommands = useProviderCommandsStore(
    useMemo(() => selectProviderCommands(provider, cwd, threadId), [provider, cwd, threadId]),
  ).commands;
  const loadProviderCommands = useProviderCommandsStore((s) => s.loadCommands);
  const hasGoal = storedGoal !== null;
  useEffect(() => {
    // Resume's phrase depends on whether the provider has its own `/goal`;
    // otherwise the command list only loads when the slash popup opens.
    if (conversationWritable && hasGoal) void loadProviderCommands(provider, cwd, false, threadId);
  }, [conversationWritable, hasGoal, provider, cwd, threadId, loadProviderCommands]);
  const [messageJumpRequest, setMessageJumpRequest] = useState<{
    itemId: string;
    turnId?: string | null;
    nonce: number;
  } | null>(null);
  // Where an interrupted run stopped. Scanned only while the goal is cut off,
  // so streaming deltas never pay for it.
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
      // Both send the way the Continue chip does: through the normal send
      // path, leaving whatever the user is typing in place.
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
            onRespond: (requestId, decision) => {
              void handleRespond(requestId, decision);
            },
            onJump: (itemId) =>
              setMessageJumpRequest((current) => ({
                itemId,
                nonce: (current?.nonce ?? 0) + 1,
              })),
          })
        : null,
    [conversationWritable, messages, handleRespond],
  );
  // Composer shortcuts: steer with the first live queued turn, or load the
  // newest queued turn into the composer.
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
  // A subagent drill-in keeps only the remote-task failure: the design shows
  // the rest in the conversation view, but the parent stays subscribed and
  // its Retry still applies. Keyed by thread so the open list never leaks
  // across a thread switch.
  const stripEl = enteredSubagent ? (
    <ComposerStrip key={threadId ?? "no-thread"} occupants={[remoteTasksRow]} />
  ) : (
    <ComposerStrip
      key={threadId ?? "no-thread"}
      goal={stripGoal}
      tasks={stripTasks}
      occupants={[
        pendingApprovalOccupant,
        errorOccupant,
        usageOccupant,
        monitoringOccupant,
        childInput,
        delegationOccupant,
        subagentOccupant,
        remoteTasksRow,
      ]}
      queue={
        threadId && queued.length > 0 ? (
          <QueuedTurnsList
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
  );

  // A file drag anywhere over the pane turns a collapsed composer pill into
  // a drop target. Counted, so crossing child elements doesn't flicker.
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

  // The composer region floats over the transcript. Its measured height
  // publishes `--composer-overlay-height` for the footer reserve and fade,
  // so the tail can still be scrolled clear of the overlay. Re-pin a reader
  // who was at the live edge when the region changed height (the pill
  // expanding, a question card opening).
  // Content above no longer slides as the region grows — it is out of flow —
  // so the old scrollTop-by-delta correction would now double-count.
  const paneRootRef = useRef<HTMLDivElement | null>(null);
  const composerRegionRef = useRef<HTMLDivElement | null>(null);
  const hasTranscript = messages.length > 0 && !enteredSubagent;
  useEffect(() => {
    if (!hasTranscript) return;
    const region = composerRegionRef.current;
    const root = paneRootRef.current;
    if (!region || !root || typeof ResizeObserver === "undefined") return;

    let viewport: HTMLElement | null = null;
    // Geometry as of the last scroll: by the time the observer fires the
    // reserve has already changed, so "was at the end" has to be judged
    // against the scrollHeight that was live when the reader last moved.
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

  // Reading-back state is stamped straight onto the pane root instead of
  // held in React state: it flips on scroll, so keep this presentation signal
  // independent of the expensive composer subtree. Docked controls remain
  // opaque; the transcript viewport owns the edge fade.
  const handleReadingBackChange = useCallback((readingBack: boolean) => {
    const root = paneRootRef.current;
    if (!root) return;
    if (readingBack) root.setAttribute("data-reading-back", "");
    else root.removeAttribute("data-reading-back");
  }, []);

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
      // An empty pane reads as a new chat: "Describe what you want the
      // agent to do…" until the first turn lands (design D10 copy). A thread
      // still loading its history is not a new chat.
      isDraft={messages.length === 0 && !hydrating}
      // A local first send replaces ChatHomeLanding with the transcript;
      // a promoted lazy draft replaces DraftChatSurface with this pane.
      // Both swaps create a new textarea, so explicitly carry keyboard
      // focus across them. Existing-thread mounts have neither signal and
      // therefore do not steal focus.
      focusOnMount={isSending || localSendFocusRef.current || focusComposerAfterPromotion}
      // In a subagent drill-in the composer stays parent-bound; only the
      // placeholder changes to make that explicit (design copy).
      placeholderOverride={
        enteredSubagent ? "Steering goes to the orchestrator…" : undefined
      }
      hasActiveGoal={hasGoal}
      zone1Override={zone1Override}
      belowComposerSlot={mobile ? undefined : contextRow}
      onSteerNextQueued={steerNextQueued}
      onEditLastQueued={editLastQueued}
      submitHint={queueEditor.editingId ? "Enter to save the queued message · Esc to cancel" : null}
      submitWhenEmpty={queueEditor.editingHasImages}
      stripSlot={<>{stripEl}{importResumeNotice}{!conversationWritable && conversationCheckNotice}</>}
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
      // Real streaming only — a follow-up sent while this is true gets
      // QUEUED, not blocked. `sending` blocks re-submit during the send
      // RPC ack-lag without blocking queueing.
      streaming={streaming}
      supportsSteering={capabilities?.supports_steering ?? false}
      sending={isSending}
      // Dead-run recovery (issue #154): a Continue chip in the composer
      // strip when the last run died and nothing is in flight.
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
      onRemoveAttachment={(id) => {
        if (!threadId) return;
        // Best-effort delete of the backend staging file if this chip
        // was an image that already staged.
        const staged = useAgentChatStore
          .getState()
          .threads[threadId]?.stagedAttachments.find(
            (a) => a.id === id,
          )?.stagedImage;
        if (staged) discardStagedImage(staged.path);
        removeStagedAttachment(threadId, id);
      }}
      onToggleExpandPr={handleToggleExpandPr}
      onAttachFile={conversationWritable ? handleAttachFile : undefined}
      onAttachFolder={conversationWritable ? handleAttachFolder : undefined}
      onAttachIssue={conversationWritable ? handleAttachIssue : undefined}
      onAttachPr={conversationWritable ? handleAttachPr : undefined}
      onAttachSession={conversationWritable ? handleAttachSession : undefined}
      onDelegateTask={delegationAvailable && allowRuntimeIntent && threadId ? () => setDelegateDialogThread(threadId) : undefined}
      onAttachImage={conversationWritable ? handleAttachImage : undefined}
      modelSupportsImages={provider === "acp" ? acpCatalog?.supports_images ?? false : activeModel?.supports_images ?? false}
      repoSupported={repoSupported}
      providerKind={workspaceProviderKind}
      providerCliInstalled={providerCliInstalled}
      providerAuthenticated={providerAuthenticated}
      onDraftChange={(next) => {
        if (!conversationWritable) return;
        if (threadId) {
          setInputDraft(threadId, next);
          return;
        }
        pendingSessionDraftRef.current = next;
        setPendingSessionDraft(next);
      }}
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
      onFocusCapture={() => { if (allowRuntimeIntent) observeProviderRuntimeIntent(provider); }}
      onKeyDownCapture={() => { if (allowRuntimeIntent) observeProviderRuntimeIntent(provider); }}
      onPointerDownCapture={() => { if (allowRuntimeIntent) observeProviderRuntimeIntent(provider); }}
    >
      {/* Provider runtime health (probe-backed, TTL-cached): a dead CLI
          used to fail silently into a perpetual "Working…" spinner.
          Renders as a floating top overlay; needs `relative` above. */}
      {conversationWritable && (
        <ProviderStatusNotice provider={provider} workspaceId={paneWorkspaceId} />
      )}
      {conversationWritable && <ProviderUpdateNotice provider={provider} threadId={threadId} remote={providerUpdatesRemote} />}
      {threadId && <DeliveryAttention key={threadId} threadId={threadId} />}
      {transcriptMessages.length === 0 && !hydrating ? (
        <ChatHomeLanding composer={composerEl} workspaceId={paneWorkspaceId} />
      ) : (
        <>
          {enteredSubagent ? (
            // Drill-in: breadcrumb sub-header + read-only sub-transcript.
            // The composer below stays wired to the parent thread.
            <>
              <SubagentBreadcrumb
                subagent={enteredSubagent}
                ordinal={subagentOrdinal(messages, enteredSubagent.id)}
                onBack={handleExitSubagent}
              />
              <div className="flex-1 min-h-0 w-full overflow-y-auto">
                <SubagentView
                  subagent={enteredSubagent}
                  requests={enteredSubagentRequests}
                  workspaceId={workspaceIdForPane}
                  cwd={cwd}
                />
              </div>
            </>
          ) : transcriptMessages.length === 0 ? (
            <TranscriptSkeleton />
          ) : (
            <ChatForkProvider
              threadId={threadId}
              provider={provider}
              workspaceId={workspaceIdForPane}
              messages={transcriptMessages}
              checkpointByNonce={turnCheckpointByNonce}
              busy={transcriptStreaming}
              enabled={conversationWritable}
            >
            <ChatTranscript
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
              onRevertTurn={conversationWritable ? handleRequestTurnRevert : undefined}
              revertingTurnIndex={revertingTurnIndex}
              onEnterSubagent={handleEnterSubagent}
              workspaceId={workspaceIdForPane}
              cwd={cwd}
              onReadingBackChange={handleReadingBackChange}
            />
            </ChatForkProvider>
          )}
          {/* Composer region (design D10): groups the whole composer
              column — AskUserQuestion panel, debug banner, the strip and
              the composer pill. Floats over the bottom of the scrolling
              transcript rather than sitting below it. The viewport fades
              the thread before it reaches these opaque controls. It reserves
              the region's measured height in its footer, so nothing is
              permanently hidden underneath. Observed to publish that
              height and to pin the live edge while it changes.
              `pointer-events-none` keeps the empty column gutters
              transparent to selection and clicks on the rows behind; the
              cards inside opt themselves back in. */}
          <div
            ref={composerRegionRef}
            className={
              // Only the parent transcript reserves space for an overlay.
              // Keep drill-in in normal flow so its final rows remain visible.
              enteredSubagent
                ? "pt-3.5"
                : "pointer-events-none absolute inset-x-0 bottom-0 z-10 pt-3.5"
            }
          >
            {conversationWritable && pendingInputPanelEl}
            {conversationWritable && (
              <SecretRequestPanel requests={secretRequests} />
            )}
            {conversationWritable && threadId && (
              <AsyncQuestionPanel
                threadId={threadId}
                working={streaming}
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
              // Docked in a `pointer-events-none` region, so the banner's
              // own buttons have to opt back in.
              <div className="pointer-events-auto">{debugBannerEl}</div>
            )}
            {mobile && conversationWritable && !enteredSubagent && paneWorkspaceId && (
              <MobileComposerChips workspaceId={paneWorkspaceId} />
            )}
            {composerEl}
          </div>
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
        onConfirm={() => void handleConfirmTurnRevert()}
      />
    </div>
  );
}

// Frozen module-scope sentinels: a null-thread read has to hand back the
// SAME array every time or the `?? []` fallback silently defeats the
// identity checks the memoized transcript depends on.
const EMPTY_MESSAGES = Object.freeze([]) as unknown as ChatViewItem[];
const EMPTY_REQUESTS = Object.freeze([]) as unknown as PermissionRequestItem[];
const EMPTY_ATTACHMENTS = Object.freeze([]) as unknown as Attachment[];
const NO_CHAT_WORKFLOWS: ChatWorkflowLink[] = [];
