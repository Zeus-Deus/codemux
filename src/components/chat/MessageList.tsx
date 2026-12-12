import { SubagentNavigationContext, type OpenSubagent } from "./subagent-navigation";
import { isDelegationResultsMessage } from "@/lib/agent-chat/message-provenance";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { useContributions } from "@/contrib/react/use-contributions";
import { TOOL_RENDERER_AREA } from "@/sdk/areas";
import { ContribBoundary, ContribRender } from "@/contrib/react/boundary";
import { findPluginToolRenderer } from "@/contrib/tool-renderers";
import { useMobileHistory } from "@/components/mobile/mobile-history";
import {
  ArrowDown,
  ChevronDown,
  ChevronRight,
  CirclePause,
  Hourglass,
  RotateCw,
  TriangleAlert,
  X,
} from "lucide-react";
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker";
import {
  LegendList,
  type AnchoredEndSpaceConfig,
  type LegendListRef,
} from "@legendapp/list/react";
import { useReducedMotionConfig } from "motion/react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { Button } from "@/components/ui/button";
import { isInlineHtmlRender } from "@/lib/agent-chat/html-render";
import {
  isAppReceipt,
  type ChatViewItem,
  type PermissionRequestItem,
} from "@/lib/agent-chat/types";
import { isRestartResumeText } from "@/lib/agent-chat/restart-resume";
import {
  isAutoResumeText,
  usageLimitRecordText,
} from "@/lib/agent-chat/usage-limit";
import { cn } from "@/lib/utils";
import type { ApprovalDecision } from "@/tauri/events";
import type { AgentChatProviderKind } from "@/tauri/types";
import type { AgentChatTurnCheckpointRecord } from "@/tauri/commands";

import { ActivityBlock } from "./ActivityBlock";
import { AskResolvedLine } from "./ask";
import { AssistantMessage } from "./AssistantMessage";
import { ChatForkMarker } from "./ChatFork";
import { DelegationCard } from "./DelegationCard";
import { SuggestedTasksCard } from "./SuggestedTasksCard";
import { SubagentNotificationRow } from "./SubagentNotificationRow";
import { ChildOriginMarker } from "./ChildOriginMarker";
import { ContextHandoffDivider, ContextHandoffFailure } from "./ContextHandoff";
import { ProviderSwitchDivider } from "./ProviderSwitchDivider";
import { MessageTrail } from "./MessageTrail";
import { PermissionRequestBlock } from "./PermissionRequestBlock";
import { PlanProposalBlock } from "./PlanProposalBlock";
import { ReasoningBlock } from "./ReasoningBlock";
import { StreamingMarker } from "./StreamingMarker";
import { isTaskSummaryTool, TaskSummaryCard } from "./TaskSummaryCard";
import { SignInNotice } from "./SignInNotice";
import { HtmlRenderFrame } from "./HtmlRenderFrame";
import { pluginCardFromToolItem } from "@/components/plugins/cards";
import { PluginConversationCard } from "@/components/plugins/PluginConversationCard";
import { ToolCallCard } from "./ToolCallCard";
import { TurnChangesChip } from "./TurnChangesChip";
import { TurnDiffDialog } from "./TurnDiffDialog";
import { AsyncQuestionRecord } from "./AsyncQuestionPanel";
import { UserInputAnswer } from "./UserInputAnswer";
import { UserMessage } from "./UserMessage";
import { RemoteTaskRow } from "./remote-task-context";
import { ChatWorkflowCard } from "@/components/workflows/chat-workflow-card";
import { WorkflowRunCard } from "./WorkflowRunCard";
import { ChatFileLinkContext } from "./chat-file-link-context";
import type { ConversationSearchJumpTarget } from "./conversation-search-target";
import { resolveConversationSearchTargetIndex } from "./conversation-search-target";
import { lookupApproval } from "./always-render-keys";
import {
  getTranscriptHistory,
  getTranscriptPresentation,
  type TranscriptHistory,
} from "./transcript-derivations";
import { CHAT_COLUMN } from "./chat-column";
import { isReadingBack } from "./composer-overlay";
import { useTranscriptTopInset } from "./transcript-top-inset";
import type { TurnChangeSummary } from "./turn-changes";
import {
  subscribeTranscriptFade,
  transcriptFadeEnabled,
} from "./transcript-fade";
import {
  getAnchoredTurnMetrics,
  getSendAnchorTargetOffset,
  realContentOverflowsViewport,
  resolveSendAnchorIndex,
  SEND_ANCHOR_OFFSET,
  type SendAnchorReadyInfo,
  type SendAnchorRequest,
  type SendScrollMode,
} from "./send-scroll-state";
import {
  formatWorkedDuration,
  type WorkEntry,
  type SlotBody,
  type TranscriptSlot,
} from "./transcript-slots";
import { TickingText } from "./TickingText";
import { createTailGlide, type TailGlide } from "./tail-glide";
import { Eyebrow } from "@/components/ui/eyebrow";
import { withTimeFormat } from "@/lib/time-format";

interface Props {
  messages: ChatViewItem[];
  compacting?: boolean;
  /** Render the tail "working" shimmer marker as the last row inside the
   *  scroller content (design D9). Gated by `shouldShowThinkingIndicator`
   *  upstream so it never shows while an approval is pending or a row is
   *  already streaming its own affordance. */
  showThinking?: boolean;
  /** Thread-level streaming flag (turn in flight). Passed to the pure slot
   *  builder so the tail mechanical-step run renders as the live "Working"
   *  Activity block; also suppresses the separate StreamingMarker when a
   *  working Activity block is already the tail (one live line). */
  streaming?: boolean;
  /** Non-null while the stall watchdog has flagged this mid-turn thread
   *  as silent (issue #154). Renders an amber "no activity" notice at the
   *  transcript tail in place of the ember streaming marker. */
  stalled?: { silentForSecs: number } | null;
  /** Stops the running turn; offered on the stall notice. */
  onStop?: () => void;
  /** True when the last run never cleanly settled (child exit / crash).
   *  Renders a "Run interrupted" tail divider while not streaming. */
  interrupted?: boolean;
  /** The new-turn scroll contract's navigation intent (see
   *  `send-scroll-state.ts`). `AgentChatPane` issues one in the same batch as
   *  the optimistic `appendUserMessage`, carrying that bubble's `clientNonce`
   *  plus an incrementing `nonce`. Each *new* `nonce` puts the list into
   *  `anchoring-turn`: the matching prompt row is parked
   *  `SEND_ANCHOR_OFFSET` below the top and the answer streams into the space
   *  reserved beneath it. Cleared (`null`) on failed-send rollback and on
   *  thread change, which also removes that reserved space. Absent /
   *  unchanged ⇒ no forced scroll, so free-scroll through history and
   *  provider events that arrive without a send intent are untouched. */
  sendAnchor?: SendAnchorRequest | null;
  /** Pane-owned record of the send nonce whose anchor row has already been
   *  positioned. The anchor now outlives the turn (it clears only on the
   *  next send, a rollback, or a thread switch), so this bookkeeping must
   *  live above the component: a `MessageList` remount mid- or post-turn
   *  (the subagent drill-in/out swap) re-resolves the reserved space but
   *  must never re-run the one-time positioning scroll. Absent → a local
   *  ref is used (legacy callers keep the old per-mount behavior). */
  positionedNonceRef?: { current: number | null };
  /** Thread (or pane) identity. A change resets scroll intent to
   *  `following-end` so switching away and back behaves exactly like a fresh
   *  hydrated open rather than resuming a stale follow/anchor decision. */
  threadKey?: string | null;
  /** Index-capable request from the docked subagent activity bar. */
  subagentJumpRequest?: { cardId: string; subagentId?: string; nonce: number } | null;
  /** Global conversation-search deep link. `turnId` is the fallback when a
   * settled turn folded the exact assistant block out of the presentation. */
  conversationSearchJumpRequest?: (ConversationSearchJumpTarget & { nonce: number }) | null;
  onConversationSearchJumpHandled?: (nonce: number) => void;
  /** Scroll to one transcript row by item id (the goal row's Jump). */
  messageJumpRequest?: {
    itemId: string;
    /** Falls back to this turn's fold when the item is folded away. */
    turnId?: string | null;
    nonce: number;
  } | null;
  /** Optional session-created timestamp for the top session-start marker
   *  (design D2). When absent a plain "Session started" divider renders.
   *  Stage 3 wires the real value through AgentChatPane. */
  sessionStartedAt?: number;
  /** The session's chat provider. Drives the assistant-turn avatar's
   *  official mark. Stable per session, so it
   *  is safe to thread into the memoized rows. Absent → sparkle fallback. */
  provider?: AgentChatProviderKind | null;
  onRespondToRequest: (requestId: string, decision: ApprovalDecision) => void;
  onAcceptPlan: (requestId: string) => void | Promise<void>;
  onRejectPlan: (requestId: string) => void | Promise<void>;
  /** Follow-up queueing: cancel a queued user turn. `text` is passed
   *  back so the caller can restore it into the composer. */
  onCancelQueued?: (queuedId: string, text: string) => void;
  /** Follow-up queueing: send a queued user turn now (steer) —
   *  soft-interrupts the active turn and dispatches it immediately. */
  onSendQueuedNow?: (queuedId: string) => void;
  onSteerQueued?: (queuedId: string) => void;
  turnCheckpointByNonce?: ReadonlyMap<string, AgentChatTurnCheckpointRecord>;
  onRevertTurn?: (turnIndex: number) => void;
  revertingTurnIndex?: number | null;
  /** Enter a subagent's read-only drill-in (design "Enter subagent").
   *  Wired by AgentChatPane's viewMode state; absent → the card's Enter
   *  affordance is inert. */
  onEnterSubagent?: OpenSubagent;
  /** This pane's workspace id (sourced via `findWorkspaceIdForPane`).
   *  Two consumers: (a) threaded down to `WorkflowRunCard` so its
   *  "Open panel" affordance can flip the right panel to the
   *  Orchestration tab; (b) the GUI-mode background-browser session
   *  lookup for the inline chip. Absent → both affordances are inert
   *  (legacy / non-workspace-scoped callers keep byte-identical
   *  output) rather than throwing. */
  workspaceId?: string | null;
  /** Active worktree root used to resolve relative source references. */
  cwd?: string | null;
  /** Fires on transitions of "the reader has scrolled back off the live
   *  edge", which updates the overlay's geometry/state (see
   *  `READING_BACK_THRESHOLD_PX`). Boolean transitions only, never per
   *  scroll frame. Must be referentially stable — this list is memoized. */
  onReadingBackChange?: (readingBack: boolean) => void;
}

/**
 * Virtualized transcript. LegendList mounts only the visible range plus a
 * generous directional buffer, measures dynamic rows, and retains those
 * measurements for stable long-distance scrolling. Stable slot keys and
 * object reuse keep token streaming local to the changed row. The list owns
 * both history anchoring and tail following — the windowed-list architecture
 * used by comparable agent transcript UIs — instead of asking the browser to
 * lay out every transcript row.
 *
 * Memoized alongside `ChatTranscript`: with the pane's field-level store
 * subscriptions none of these props move while the composer draft changes,
 * so a keystroke stops at this boundary instead of re-entering the list.
 */
export const MessageList = memo(function MessageList({
  messages,
  compacting = false,
  showThinking = false,
  streaming = false,
  stalled = null,
  onStop,
  interrupted = false,
  sendAnchor,
  positionedNonceRef,
  threadKey,
  subagentJumpRequest,
  conversationSearchJumpRequest,
  onConversationSearchJumpHandled,
  messageJumpRequest,
  sessionStartedAt,
  provider,
  onRespondToRequest,
  onAcceptPlan,
  onRejectPlan,
  onCancelQueued,
  onSendQueuedNow,
  onSteerQueued,
  turnCheckpointByNonce,
  onRevertTurn,
  revertingTurnIndex,
  onEnterSubagent,
  workspaceId,
  cwd,
  onReadingBackChange,
}: Props) {
  const mobile = useMobileLayout();
  const fileLinkContext = useMemo(
    () => ({ workspaceId, cwd }),
    [cwd, workspaceId],
  );

  // Viewport edge fade. Read through an external store rather than called
  // inline: the decision depends on the renderer mode, which the backend
  // reports asynchronously at boot (see use-renderer-mode.ts), so a transcript
  // mounted before that lands has to pick the answer up when it arrives. The
  // getter is cached, so this settles to a stable value immediately.
  const fadeEnabled = useSyncExternalStore(
    subscribeTranscriptFade,
    transcriptFadeEnabled,
    transcriptFadeEnabled,
  );

  // Pure history derivations survive remounts by immutable messages identity,
  // not by keeping a hidden list alive. The local previous value still seeds
  // reference-map/path-array sharing when a new streaming snapshot arrives.
  const prevHistoryRef = useRef<TranscriptHistory | undefined>(undefined);
  const history = useMemo(() => {
    const next = getTranscriptHistory(messages, prevHistoryRef.current);
    prevHistoryRef.current = next;
    return next;
  }, [messages]);
  const {
    ordered,
    referenceCwdByMessageId,
    referencePathsByMessageId,
    subagentNames,
    requestsById,
  } = history;

  // Turn-fold expansion lives above the virtualized rows so recycling or
  // measurement churn never loses the user's disclosure choice.
  const [expandedTurnIds, setExpandedTurnIds] = useState<Set<string>>(
    () => new Set(),
  );
  // The turn diff dialog lives here too: a row that owned it would take it
  // down when following the live edge recycles that row.
  const [turnDiff, setTurnDiff] = useState<{ turnId: string; open: boolean } | null>(null);
  const turnDiffTriggerRef = useRef<HTMLElement | null>(null);
  const showTurnDiff = useCallback((turnId: string, trigger: HTMLElement) => {
    turnDiffTriggerRef.current = trigger;
    setTurnDiff({ turnId, open: true });
  }, []);
  useEffect(() => {
    setTurnDiff(null);
  }, [threadKey]);
  const toggleTurnFold = useCallback((turnId: string, pinnedBy: readonly string[]) => {
    setExpandedTurnIds((current) => {
      const next = new Set(current);
      if (next.has(turnId) || pinnedBy.some((id) => next.has(id))) {
        next.delete(turnId);
        for (const id of pinnedBy) next.delete(id);
      } else {
        next.add(turnId);
        foldRevealUntil = performance.now() + FOLD_REVEAL_WINDOW_MS;
      }
      return next;
    });
  }, []);
  // A work log opened mid-run pins its turn's fold open once the turn
  // settles (see `buildTranscriptSlots`).
  const keepWorkLogOpen = useCallback((entryId: string, keep: boolean) => {
    setExpandedTurnIds((current) => {
      if (current.has(entryId) === keep) return current;
      const next = new Set(current);
      if (keep) next.add(entryId);
      else next.delete(entryId);
      return next;
    });
  }, []);

  // Default collapsed slots (including live-control keys) are cached for
  // each streaming mode. Disclosure state stays local and resets as before;
  // new snapshots/expanded folds still use structural slot reuse (issue #129).
  const prevSlotsRef = useRef<TranscriptSlot[] | undefined>(undefined);
  const { slots, alwaysRenderKeys } = useMemo(() => {
    // Compaction owns the live marker; settle the ordinary activity header.
    const next = getTranscriptPresentation(
      history,
      streaming && !compacting,
      expandedTurnIds,
      prevSlotsRef.current,
    );
    prevSlotsRef.current = next.slots;
    return next;
  }, [expandedTurnIds, history, streaming, compacting]);

  // A working Activity block already shows the single live line, so the
  // separate shimmer marker is suppressed when one is the transcript tail
  // (no double indicators). The marker still fills the gap before any step
  // arrives (e.g. right after send), which is not a working Activity tail.
  const tailBody = [...slots].reverse().find(slot => !(slot.body.kind === 'item' && isAppReceipt(slot.body.item)))?.body ?? null;
  const tailIsWorkingActivity =
    tailBody?.kind === "activity" && tailBody.working;
  // `shouldShowThinkingIndicator` steps back for a running tool / streaming
  // block on the assumption that the row renders its own live affordance.
  // That assumption fails when the row is not on screen at all — folded
  // into a settled turn, or dropped as a quiet observational read — and
  // the thread would show nothing live while the agent is mid-command.
  // Reinstate the marker whenever the live tail item is invisible.
  const tailItem = [...ordered].reverse().find(item => !isAppReceipt(item)) ?? null;
  const tailItemIsLive =
    tailItem != null &&
    ((tailItem.kind === "tool_call" && tailItem.status === "running") ||
      (tailItem.kind === "reasoning" && tailItem.streaming) ||
      (tailItem.kind === "assistant_message" && tailItem.streaming));
  const tailItemVisible =
    tailItem != null && tailBody != null && slotBodyContains(tailBody, tailItem.id);
  const showLiveMarker =
    (compacting || showThinking || (streaming && tailItemIsLive && !tailItemVisible)) &&
    !tailIsWorkingActivity;

  // "Keep waiting" on the stall notice hides it until the run has been silent
  // for another full stall threshold. Any activity clears `stalled`, and the
  // snooze with it, so a fresh stall always shows.
  const [stallSnoozedUntil, setStallSnoozedUntil] = useState<number | null>(null);
  if (!stalled && stallSnoozedUntil !== null) setStallSnoozedUntil(null);
  const showStalled =
    stalled != null &&
    streaming &&
    (stallSnoozedUntil === null || stalled.silentForSecs >= stallSnoozedUntil);
  const keepWaiting = useCallback(() => {
    if (stalled) setStallSnoozedUntil(stalled.silentForSecs + STALL_THRESHOLD_SECS);
  }, [stalled]);

  const listRef = useRef<LegendListRef | null>(null);
  // Chrome floating over the viewport's top edge (the titlebar band for a
  // lone chat). Rows the reader asked to see are parked below it. Mirrored
  // into a ref so the scroll callbacks read the live value without being
  // re-created when a split toggles it.
  const topInset = useTranscriptTopInset();
  const sendAnchorOffset = SEND_ANCHOR_OFFSET + topInset;
  const topInsetRef = useRef(topInset);
  topInsetRef.current = topInset;

  // -------------------------------------------------------------------------
  // New-turn scroll contract (see send-scroll-state.ts for the state model)
  // -------------------------------------------------------------------------
  const modeRef = useRef<SendScrollMode>("following-end");
  const isAtEndRef = useRef(true);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  // The pill stays mounted for its exit animation after `showJumpToLatest`
  // goes false, and unmounts on `animationend` (reduced motion collapses the
  // animation to its end state, so that still fires).
  const [jumpPillMounted, setJumpPillMounted] = useState(false);
  if (showJumpToLatest && !jumpPillMounted) setJumpPillMounted(true);
  const approvalPending = useMemo(
    () =>
      messages.some(
        (m) =>
          m.kind === "permission_request" &&
          m.request_kind !== "user-input" &&
          m.resolution.state === "pending",
      ),
    [messages],
  );
  const pillTimerRef = useRef<number | null>(null);
  // Bumped whenever a pending "show the pill" decision is invalidated. The
  // timer callback compares against it instead of being cleared, so the
  // invalidation is a pure ref write and therefore safe to run during render.
  const pillEpochRef = useRef(0);
  // The generation pair *is* the predicate "we still own the viewport". A
  // real reader gesture bumps `userScrollGenerationRef` and drops the follow
  // claim, which invalidates every in-flight continuation below in one move —
  // each re-checks `ownsScroll()` before touching the scroll position.
  const userScrollGenerationRef = useRef(0);
  const followGenerationRef = useRef<number | null>(0);
  // Anchor lifecycle for one send nonce: measured (`onReady` handed us the
  // resolved row index) → positioned (the smooth `scrollToIndex` glide was
  // issued) → settled (`scrollend`, or the fallback timer where the event is
  // unsupported, confirmed the glide finished and the offset was re-pinned).
  // "Positioned" is nonce-keyed and pane-owned when the caller provides the
  // ref, so a remount while the anchor is still mounted never re-parks the
  // prompt; "settled" gates the stream-advance effect so a fast first token
  // cannot fight the glide.
  const anchorIndexRef = useRef<number | null>(null);
  const anchorReadyRef = useRef<{ nonce: number; info: SendAnchorReadyInfo } | null>(null);
  const localPositionedNonceRef = useRef<number | null>(null);
  const positionedRef = positionedNonceRef ?? localPositionedNonceRef;
  const settledNonceRef = useRef<number | null>(null);
  // Which nonce *this mount* actually issued the glide for. "Positioned" is
  // pane-owned and "settled" is per-mount, so without this the two records
  // disagree after a remount: the fresh mount sees an already-positioned
  // nonce, has no settle handshake in flight, and would gate the
  // stream-advance for the rest of the turn.
  const glideOwnerNonceRef = useRef<number | null>(null);
  // A positioning chain waiting on a frame. Nonce-keyed so a re-fired
  // `onReady` joins the in-flight attempt instead of starting a second one.
  const pendingPositionNonceRef = useRef<number | null>(null);
  const settleCleanupRef = useRef<(() => void) | null>(null);
  const anchorFrameRef = useRef<number | null>(null);
  const driftFrameRef = useRef<number | null>(null);
  // The anchored turn's reserved space has collapsed to nothing — the reply
  // outgrew it, so LegendList stops firing `onSizeChanged` from here on.
  const spacerCollapsedNonceRef = useRef<number | null>(null);
  // Render-visible half of the same fact: which nonce's turn has handed the
  // built-in end pin back (spacer spent *and* glide settled).
  const [endPinRestoredNonce, setEndPinRestoredNonce] = useState<number | null>(
    null,
  );

  const ownsScroll = useCallback(
    () => followGenerationRef.current === userScrollGenerationRef.current,
    [],
  );

  // Eased tail-follow (see tail-glide.ts). While a turn streams the glide,
  // not LegendList's instant end pin, keeps the reader on the live edge, so
  // new content slides up instead of arriving in per-frame steps. It lingers
  // briefly past the turn so the settle's own growth (the reply's action
  // row) glides too. Reduced motion keeps the instant pin throughout.
  const tailGlideRef = useRef<TailGlide | null>(null);
  tailGlideRef.current ??= createTailGlide(() =>
    listRef.current?.getScrollableNode(),
  );
  const tailGlide = tailGlideRef.current;
  const reduceMotion = useReducedMotionConfig() ?? false;
  const [glideLinger, setGlideLinger] = useState(false);
  const streamedRef = useRef(false);
  useEffect(() => {
    if (streaming) {
      streamedRef.current = true;
      return;
    }
    if (!streamedRef.current) return;
    streamedRef.current = false;
    setGlideLinger(true);
    const timer = window.setTimeout(() => setGlideLinger(false), TAIL_GLIDE_LINGER_MS);
    return () => {
      window.clearTimeout(timer);
      setGlideLinger(false);
    };
  }, [streaming]);
  const glideFollow = (streaming || glideLinger) && !reduceMotion;
  const glideFollowRef = useRef(glideFollow);
  glideFollowRef.current = glideFollow;
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  // A thread switch or unmount lands instantly; never carry a glide across.
  useEffect(() => () => tailGlide.cancel(), [tailGlide, threadKey]);

  // Disclosure hold. Expanding or collapsing a row (a tool card, a turn's
  // "Worked for" fold, reasoning) must leave the toggle the reader clicked
  // under their pointer. For a short settle window the end pin and the tail
  // advance stand down, and each frame cancels any drift of the toggle by
  // nudging the offset. Holds the stop function while active.
  const disclosureHoldRef = useRef<(() => void) | null>(null);
  /** Bumped by every `claimScroll` (a send, a thread switch, the jump pill).
   *  A disclosure hold started under an older claim stands down without
   *  touching the viewport, so it never fights or revokes the newer intent. */
  const claimEpochRef = useRef(0);
  const [disclosureHold, setDisclosureHold] = useState(false);
  useEffect(() => () => disclosureHoldRef.current?.(), [threadKey]);

  /** Pure ref writes only — callable from the render-phase intent block.
   *  Deliberately does not touch the positioned/settled nonce records: those
   *  are monotonic per-send facts, and a stale settle handshake left in
   *  flight no-ops on its own nonce guard. */
  const claimScroll = useCallback((mode: SendScrollMode) => {
    claimEpochRef.current += 1;
    modeRef.current = mode;
    isAtEndRef.current = true;
    followGenerationRef.current = userScrollGenerationRef.current;
    anchorIndexRef.current = null;
    spacerCollapsedNonceRef.current = null;
    pillEpochRef.current += 1;
  }, []);

  /** True while this send's positioning glide is in flight — the row has been
   *  positioned but no settle handshake has confirmed it landed. Reads the
   *  nonce through a ref so the callback identity stays stable across sends
   *  (the edge listener below is subscribed with it). */
  const sendNonceRef = useRef<number | null>(null);
  const glideInFlight = useCallback(() => {
    const nonce = sendNonceRef.current;
    return (
      nonce !== null &&
      positionedRef.current === nonce &&
      settledNonceRef.current !== nonce
    );
  }, [positionedRef]);

  /** Hand the built-in end pin back, but only once the anchored turn is
   *  genuinely spent: the reserved space has collapsed to 0 (so nothing is
   *  left to yank the parked prompt) *and* the glide has settled. Both facts
   *  arrive asynchronously and in either order, so both producers call this. */
  const maybeRestoreEndPin = useCallback((nonce: number | null) => {
    if (nonce === null) return;
    if (spacerCollapsedNonceRef.current !== nonce) return;
    if (settledNonceRef.current !== nonce) return;
    setEndPinRestoredNonce((current) => (current === nonce ? current : nonce));
  }, []);

  const hideJumpToLatest = useCallback(() => {
    pillEpochRef.current += 1;
    if (pillTimerRef.current !== null) {
      window.clearTimeout(pillTimerRef.current);
      pillTimerRef.current = null;
    }
    setShowJumpToLatest(false);
  }, []);

  /** Showing is debounced, hiding never is. LegendList reports
   *  `isAtEnd: false` throughout mount and layout settling, so an immediate
   *  show would flash the pill on every thread open. */
  const scheduleJumpToLatest = useCallback(() => {
    // Re-arm rather than bail: a timer left in flight by an intent that has
    // since been invalidated must not block the next honest request.
    if (pillTimerRef.current !== null) {
      window.clearTimeout(pillTimerRef.current);
    }
    const epoch = pillEpochRef.current;
    pillTimerRef.current = window.setTimeout(() => {
      pillTimerRef.current = null;
      if (pillEpochRef.current !== epoch) return;
      setShowJumpToLatest(true);
    }, JUMP_PILL_SHOW_DELAY_MS);
  }, []);

  /** A real reader gesture (or a deliberate jump elsewhere in the
   *  transcript) permanently retires the current live-follow claim. */
  const cancelFollowForUserNavigation = useCallback(() => {
    tailGlide.cancel();
    disclosureHoldRef.current?.();
    userScrollGenerationRef.current += 1;
    followGenerationRef.current = null;
    modeRef.current = "free-scrolling";
    anchorIndexRef.current = null;
    // LegendList reports the edge signal only on TRANSITIONS, so a gesture
    // landing while the value is already false gets no event of its own.
    // This is the moment the viewport changes hands, so it is also where the
    // pill decision belongs for a reader who is already off the edge —
    // otherwise they browse history with no way back.
    const state = listRef.current?.getState();
    const atEnd = state ? (state.isNearEnd ?? state.isAtEnd) : undefined;
    if (atEnd === undefined) return;
    isAtEndRef.current = atEnd;
    if (atEnd) {
      hideJumpToLatest();
    } else {
      scheduleJumpToLatest();
    }
  }, [hideJumpToLatest, scheduleJumpToLatest, tailGlide]);

  /** A disclosure opened just above the composer can render its whole body
   *  under the composer overlay, leaving a rotated chevron as the only
   *  feedback. Glide just far enough to show the start of the body, never
   *  so far that the toggle the reader clicked leaves the top of the view. */
  const revealOpenedDisclosure = useCallback(
    (viewport: HTMLElement, toggle: HTMLElement) => {
      if (!toggle.isConnected || toggle.getAttribute("aria-expanded") !== "true") {
        return;
      }
      const viewRect = viewport.getBoundingClientRect();
      const toggleRect = toggle.getBoundingClientRect();
      const overlay =
        parseFloat(
          getComputedStyle(viewport).getPropertyValue("--composer-overlay-height"),
        ) || 0;
      const visibleBelow = viewRect.bottom - overlay - toggleRect.bottom;
      const need = DISCLOSURE_REVEAL_PX - visibleBelow;
      if (need <= 1) return;
      const room = toggleRect.top - (viewRect.top + topInsetRef.current) - 8;
      const distance = Math.min(need, room);
      if (distance <= 1) return;
      viewport.scrollBy({
        top: distance,
        behavior: prefersReducedMotion() ? "auto" : "smooth",
      });
    },
    [],
  );

  /** Start a disclosure hold for `toggle` (see `disclosureHoldRef`). When it
   *  ends with the live edge pushed out of view, the reader is reading the
   *  row they opened, so follow is released like any other navigation; the
   *  next token must not drag them back to the tail. */
  const holdDisclosure = useCallback(
    (toggle: HTMLElement) => {
      const viewport = listRef.current?.getScrollableNode();
      if (!viewport) return;
      disclosureHoldRef.current?.();
      tailGlide.cancel();
      const top = toggle.getBoundingClientRect().top;
      const until = performance.now() + DISCLOSURE_SETTLE_MS;
      const epoch = claimEpochRef.current;
      let frame: number | null = null;
      const stop = () => {
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
        if (disclosureHoldRef.current === stop) disclosureHoldRef.current = null;
        setDisclosureHold(false);
      };
      const pin = () => {
        frame = null;
        if (claimEpochRef.current !== epoch) {
          stop();
          return;
        }
        if (toggle.isConnected) {
          const drift = toggle.getBoundingClientRect().top - top;
          if (Math.abs(drift) >= 0.5) viewport.scrollTop += drift;
        }
        if (performance.now() < until) {
          frame = requestAnimationFrame(pin);
          return;
        }
        stop();
        // A live turn keeps the tail in charge: no reveal glide while it
        // streams and we still follow it.
        const followingLiveTail = ownsScroll() && streamingRef.current;
        const maxScroll = viewport.scrollHeight - viewport.clientHeight;
        if (ownsScroll() && viewport.scrollTop < maxScroll - 1) {
          cancelFollowForUserNavigation();
        }
        if (!followingLiveTail) revealOpenedDisclosure(viewport, toggle);
      };
      disclosureHoldRef.current = stop;
      setDisclosureHold(true);
      frame = requestAnimationFrame(pin);
    },
    [cancelFollowForUserNavigation, ownsScroll, revealOpenedDisclosure, tailGlide],
  );

  // Apply a send's navigation intent synchronously, during the same render
  // that first sees it — not in an effect. The composer's optimistic row and
  // this intent land in one commit, so the list must already be in
  // `anchoring-turn` (and the pill already hidden) by the time LegendList
  // measures that row.
  const anchorClientNonce = sendAnchor?.clientNonce ?? null;
  const sendNonce = sendAnchor?.nonce ?? null;
  sendNonceRef.current = sendNonce;
  // Deliberately seeded `null`, not with the current nonce: a list that
  // mounts with an anchor already in hand (a pane remounting after a
  // workspace switch) still has to honour it.
  const lastSendNonceRef = useRef<number | null>(null);
  const lastThreadKeyRef = useRef<string | null | undefined>(threadKey);
  if (lastThreadKeyRef.current !== threadKey) {
    // Thread / pane identity changed: behave like a fresh hydrated open
    // rather than resuming a stale follow or anchor decision.
    lastThreadKeyRef.current = threadKey;
    // Disclosure belongs to the thread, not to an effect connection. Activity
    // reconnects effects with the same retained state on every reveal.
    setExpandedTurnIds(new Set());
    lastSendNonceRef.current = sendNonce;
    claimScroll("following-end");
    setShowJumpToLatest(false);
    setJumpPillMounted(false);
    setEndPinRestoredNonce(null);
  } else if (sendNonce !== lastSendNonceRef.current) {
    lastSendNonceRef.current = sendNonce;
    setEndPinRestoredNonce(null);
    if (sendAnchor) {
      claimScroll("anchoring-turn");
      setShowJumpToLatest(false);
    } else if (ownsScroll()) {
      // The anchor was cleared — a failed-send rollback — while we still
      // own the viewport. The reserved end space goes away and plain tail
      // following takes over. (A turn settling no longer clears the anchor:
      // it persists until the next send or a thread switch, so the reserved
      // space collapsing can never yank a parked prompt mid-read.)
      claimScroll("following-end");
      setShowJumpToLatest(false);
    } else {
      // Same clear, but the reader has gestured into free-scrolling. Drop
      // the anchor bookkeeping only: a rollback must never yank a reader
      // who deliberately scrolled away back to the tail.
      anchorIndexRef.current = null;
    }
  }

  useEffect(
    () => () => {
      if (pillTimerRef.current !== null) {
        window.clearTimeout(pillTimerRef.current);
      }
      if (anchorFrameRef.current !== null) {
        cancelAnimationFrame(anchorFrameRef.current);
      }
      if (driftFrameRef.current !== null) {
        cancelAnimationFrame(driftFrameRef.current);
      }
      // A chain still waiting on a frame must not resume after unmount, and
      // a nonce that never reached the positioning step must not read as
      // positioned to the next mount.
      pendingPositionNonceRef.current = null;
      settleCleanupRef.current?.();
      // Hiding destroys the settle handshake but retains these refs. Do not
      // leave stream advancement waiting forever for a canceled callback.
      // The already-issued positioning remains one-shot; a later send owns
      // a different nonce and must make its own placement decision.
      if (glideOwnerNonceRef.current !== null) {
        settledNonceRef.current = glideOwnerNonceRef.current;
        glideOwnerNonceRef.current = null;
      }
    },
    [],
  );

  const handleIsAtEndChange = useCallback(
    (atEnd: boolean) => {
      // Record reality FIRST, on every event, including ones we go on to
      // swallow. The listener is edge-triggered, so a swallowed value that
      // never reaches this ref leaves us disagreeing with the list for as
      // long as that value holds — and the disagreement then eats the
      // *next* real transition via the dedup below.
      const changed = isAtEndRef.current !== atEnd;
      isAtEndRef.current = atEnd;
      if (!atEnd && ownsScroll()) {
        // We are the one driving. A transient "not at end" while mounting,
        // while the anchored row is being positioned, or while the reserved
        // end space is consumed is layout settling — not the reader leaving.
        hideJumpToLatest();
        return;
      }
      if (atEnd && ownsScroll() && glideInFlight()) {
        // Mid-glide the viewport passes inside LegendList's near-end
        // threshold (half a viewport), so the list truthfully reports "at
        // end" while we are still travelling. Promoting that to
        // `following-end` would hand the next streamed token the follow
        // branch, whose instant `scrollToEnd` cuts the glide to wherever it
        // happened to be. Stay in `anchoring-turn` until the settle
        // handshake lands; a real reader gesture still wins, because it
        // drops the follow claim and `ownsScroll()` goes false.
        hideJumpToLatest();
        return;
      }
      if (!changed) return;
      if (atEnd) {
        // Scrolling back to the edge re-claims live follow, even after a
        // gesture had released it.
        modeRef.current = "following-end";
        followGenerationRef.current = userScrollGenerationRef.current;
        hideJumpToLatest();
      } else {
        modeRef.current = "free-scrolling";
        followGenerationRef.current = null;
        scheduleJumpToLatest();
      }
    },
    [glideInFlight, hideJumpToLatest, ownsScroll, scheduleJumpToLatest],
  );

  useMobileHistory({ enabled: mobile, workspaceId, threadKey, slots, listRef, onNavigate: cancelFollowForUserNavigation });

  // The edge signal is `isNearEnd` (LegendList's `onEndReachedThreshold`,
  // default 0.5 — within half a viewport of the end), not the hairline
  // `isAtEnd`. Two consequences, both deliberate: the pill only appears once
  // the reader is meaningfully away from the live edge, and drifting back
  // within half a viewport of the end re-claims follow. `isAtEnd` remains as
  // the fallback for list doubles that do not model the near signal.
  useEffect(() => {
    const state = listRef.current?.getState();
    if (!state) return;
    const atEnd = state.isNearEnd ?? state.isAtEnd;
    handleIsAtEndChange(atEnd);
    // Reconnecting with the same off-edge value is not an edge transition,
    // but its pending pill timer was canceled by cleanup.
    if (!atEnd && !ownsScroll()) scheduleJumpToLatest();
    return state.listen("isNearEnd", handleIsAtEndChange);
  }, [handleIsAtEndChange, ownsScroll, scheduleJumpToLatest]);

  // Only genuine navigation gestures release follow. Deliberately NOT
  // `scroll`: every programmatic correction below emits one, and treating
  // those as reader intent is exactly the bug that left the pill stuck on.
  useEffect(() => {
    let removeListeners: (() => void) | null = null;
    const frame = requestAnimationFrame(() => {
      const viewport = listRef.current?.getScrollableNode();
      if (!viewport) return;
      const onGesture = () => cancelFollowForUserNavigation();
      // `pointerdown` is here for scrollbar drags, which target the scroll
      // container itself. A press on a row targets a descendant — accepting
      // a plan, answering an approval, expanding a tool card, or just
      // starting a text selection — and must NOT retire follow: while an
      // anchor is mounted the built-in end pin is off and the advance effect
      // is the only thing moving the viewport, so cancelling on an ordinary
      // click would freeze the transcript for the rest of a live run.
      // `scrollbar-gutter: stable both-edges` also reserves an empty gutter
      // on the left, and a press there targets the scroller too, so only a
      // press within the scrollbar's reach of the right edge counts.
      const onPointerDown = (event: PointerEvent) => {
        if (event.target !== viewport) return;
        const scrollbarReach = Math.max(
          16,
          viewport.offsetWidth - viewport.clientWidth,
        );
        const { right } = viewport.getBoundingClientRect();
        if (event.clientX < right - scrollbarReach) return;
        cancelFollowForUserNavigation();
      };
      // Keyboard scrolling is navigation too. Editable targets keep their
      // keys: arrows inside an answer field move the caret, not the list.
      // Space on a control (Copy, a fold, an approval) activates it rather
      // than scrolling, so it must not retire follow any more than a click.
      const onKeyDown = (event: KeyboardEvent) => {
        if (!SCROLL_KEYS.has(event.key)) return;
        const target = event.target as HTMLElement | null;
        if (target?.closest("input, textarea, select, [contenteditable='true']"))
          return;
        if (event.key === " " && target?.closest(SPACE_ACTIVATED_CONTROLS))
          return;
        cancelFollowForUserNavigation();
      };
      viewport.addEventListener("wheel", onGesture, { passive: true });
      viewport.addEventListener("touchmove", onGesture, { passive: true });
      viewport.addEventListener("pointerdown", onPointerDown, {
        passive: true,
      });
      // Capture phase, so the toggle's position is read before its row
      // re-renders. Popup triggers also carry `aria-expanded` but open an
      // overlay rather than resizing the row.
      const onDisclosureClick = (event: MouseEvent) => {
        const target = event.target as Element | null;
        const toggle = target?.closest?.("[aria-expanded]:not([aria-haspopup])");
        if (toggle instanceof HTMLElement && viewport.contains(toggle)) {
          holdDisclosure(toggle);
        }
      };
      viewport.addEventListener("keydown", onKeyDown);
      viewport.addEventListener("click", onDisclosureClick, { capture: true });
      removeListeners = () => {
        viewport.removeEventListener("wheel", onGesture);
        viewport.removeEventListener("touchmove", onGesture);
        viewport.removeEventListener("pointerdown", onPointerDown);
        viewport.removeEventListener("keydown", onKeyDown);
        viewport.removeEventListener("click", onDisclosureClick, {
          capture: true,
        });
      };
    });
    return () => {
      cancelAnimationFrame(frame);
      removeListeners?.();
    };
  }, [cancelFollowForUserNavigation, holdDisclosure, threadKey]);

  /** LegendList has measured the anchored row and reserved the end space
   *  below it. Position the row exactly once per send nonce — as a smooth
   *  glide, so a follow-up in a long thread visibly travels to its parked
   *  spot instead of teleporting. A `scrollend` listener (with a fallback
   *  timer, since the event is not universal) then re-pins the landed offset
   *  instantly to kill any residual momentum and marks the nonce settled,
   *  which is what re-arms the stream-advance effect. */
  const handleAnchorReady = useCallback(
    (info: SendAnchorReadyInfo) => {
      const clientNonce = anchorClientNonce;
      const nonce = sendNonce;
      const anchorIndex = info.anchorIndex;
      if (!clientNonce || nonce === null || anchorIndex === undefined) return;
      anchorReadyRef.current = { nonce, info };
      // Always refresh the index: rows landing above the prompt shift it.
      anchorIndexRef.current = anchorIndex;

      if (positionedRef.current === nonce) {
        // Already parked. If *this* mount ran the glide, its settle handshake
        // owns the settled mark and must not be short-circuited here — a
        // re-fired `onReady` mid-glide would otherwise open the advance gate
        // and cut the animation. If it did not, this is a remount under a
        // still-live anchor: there is no glide in flight and nothing else
        // will ever mark the nonce, so record it now. Without this the
        // advance decision stays gated for the rest of the turn.
        if (glideOwnerNonceRef.current !== nonce) {
          settledNonceRef.current = nonce;
          maybeRestoreEndPin(nonce);
        }
        return;
      }
      // A chain for this nonce is already waiting on a frame — the refreshed
      // index above is all it needed.
      if (pendingPositionNonceRef.current === nonce) return;
      pendingPositionNonceRef.current = nonce;

      const position = (attemptsLeft: number) => {
        anchorFrameRef.current = requestAnimationFrame(() => {
          anchorFrameRef.current = null;
          if (pendingPositionNonceRef.current !== nonce) return;
          if (!ownsScroll()) {
            pendingPositionNonceRef.current = null;
            return;
          }
          const list = listRef.current;
          if (!list) {
            // The ref can still be empty on the frame the list mounts;
            // retry on later frames rather than assuming a fixed delay.
            if (attemptsLeft > 0) position(attemptsLeft - 1);
            else pendingPositionNonceRef.current = null;
            return;
          }
          pendingPositionNonceRef.current = null;
          // Recorded HERE, not before the frame: everything above can bail
          // (unmount, a reader gesture, a list ref that never appears), and a
          // nonce marked positioned on a path that never parks it and never
          // settles it gates the stream-advance for the whole turn.
          positionedRef.current = nonce;
          glideOwnerNonceRef.current = nonce;

          const targetIndex = anchorIndexRef.current ?? anchorIndex;
          const reposition = (animated: boolean) =>
            listRef.current?.scrollToIndex({
              index: anchorIndexRef.current ?? targetIndex,
              animated,
              viewPosition: 0,
              viewOffset: SEND_ANCHOR_OFFSET + topInsetRef.current,
            });

          const animated = !prefersReducedMotion();
          if (animated) {
            const viewport = list.getScrollableNode();
            settleCleanupRef.current?.();
            let finished = false;
            /** `viaTimeout` distinguishes the two ways a glide can end, which
             *  need different landings — see the branches below. */
            const settle = (viaTimeout: boolean) => {
              if (finished) return;
              finished = true;
              window.clearTimeout(fallback);
              viewport?.removeEventListener("scrollend", onScrollEnd);
              settleCleanupRef.current = null;
              settledNonceRef.current = nonce;
              maybeRestoreEndPin(nonce);
              // A newer send or a reader gesture owns the viewport now —
              // re-pinning would fight the new owner.
              if (positionedRef.current !== nonce || !ownsScroll()) return;
              const current = listRef.current;
              if (!current) return;
              if (viaTimeout) {
                // No `scrollend` arrived. On WebKitGTK the event is never
                // emitted at all, so this is the *primary* path there and the
                // animation may still be mid-travel: pinning the current
                // offset would park the prompt at an arbitrary point. Re-issue
                // the instant placement instead — it kills the momentum AND
                // lands on the contract's 16px offset.
                void reposition(false);
                return;
              }
              void current.scrollToOffset({
                offset: current.getState().scroll,
                animated: false,
              });
            };
            /** `scrollend` carries no identity, so correlate it with this
             *  glide's intended landing before trusting it. A stray event from
             *  an unrelated smooth scroll (the "Jump to latest" pill) would
             *  otherwise settle the nonce from the middle of the travel. A
             *  rejected event costs nothing: the fallback timer below still
             *  bounds the wait, and it lands on the target authoritatively. */
            const onScrollEnd = () => {
              if (finished) return;
              if (!landedOnAnchorTarget(
                  listRef.current,
                  anchorIndexRef.current ?? targetIndex,
                  SEND_ANCHOR_OFFSET + topInsetRef.current,
                )) {
                // Not our glide (or not there yet) — keep listening.
                viewport?.addEventListener("scrollend", onScrollEnd, {
                  once: true,
                });
                return;
              }
              settle(false);
            };
            const fallback = window.setTimeout(
              () => settle(true),
              SEND_ANCHOR_SETTLE_FALLBACK_MS,
            );
            viewport?.addEventListener("scrollend", onScrollEnd, { once: true });
            settleCleanupRef.current = () => {
              finished = true;
              window.clearTimeout(fallback);
              viewport?.removeEventListener("scrollend", onScrollEnd);
              settleCleanupRef.current = null;
            };
          } else {
            settledNonceRef.current = nonce;
            maybeRestoreEndPin(nonce);
          }
          void reposition(animated);
        });
      };
      position(ANCHOR_POSITION_ATTEMPTS);
    },
    [anchorClientNonce, maybeRestoreEndPin, ownsScroll, positionedRef, sendNonce],
  );

  // LegendList emits readiness on geometry changes, not on effect reconnect.
  // Retry only an already-measured, still-current intent whose frame was
  // canceled while hidden; the positioner's nonce guards keep this one-shot.
  useEffect(() => {
    const ready = anchorReadyRef.current;
    if (ready && ready.nonce === sendNonce) handleAnchorReady(ready.info);
  }, [handleAnchorReady, sendNonce]);

  // Two nested frames let LegendList lay out and measure new content before
  // the advance decision reads its geometry. One scheduler is shared by the
  // streaming effect below and the spacer's `onSizeChanged`; re-scheduling
  // cancels the in-flight pair so bursts coalesce to one decision per frame.
  const advanceRef = useRef<() => void>(() => {});
  const advanceFramesRef = useRef<{ first: number | null; second: number | null }>(
    { first: null, second: null },
  );
  const cancelScheduledAdvance = useCallback(() => {
    const frames = advanceFramesRef.current;
    if (frames.first !== null) cancelAnimationFrame(frames.first);
    if (frames.second !== null) cancelAnimationFrame(frames.second);
    frames.first = null;
    frames.second = null;
  }, []);
  const scheduleAdvance = useCallback(() => {
    cancelScheduledAdvance();
    const frames = advanceFramesRef.current;
    frames.first = requestAnimationFrame(() => {
      frames.first = null;
      frames.second = requestAnimationFrame(() => {
        frames.second = null;
        advanceRef.current();
      });
    });
  }, [cancelScheduledAdvance]);
  useEffect(() => cancelScheduledAdvance, [cancelScheduledAdvance]);

  /** The reserved space resized under the reader. Following: re-run the
   *  advance decision — this is what keeps the tail revealed for layout
   *  growth that arrives with no data change (a late-loading image), the job
   *  LegendList's disabled end pin can no longer do while an anchor is
   *  mounted. Free-scrolling: restore the captured offset if the browser
   *  drifted it by a hair, so the resize is imperceptible. */
  const handleAnchorSizeChanged = useCallback(
    (size?: number) => {
      // The reply has eaten the whole reserved space. LegendList pins the
      // spacer at 0 and stops calling back from here on, so this is the last
      // chance to bound the window in which the built-in end pin stays off —
      // otherwise, with the anchor no longer expiring, late layout growth
      // would never reveal the tail again for the rest of the thread.
      if (typeof size === "number" && size <= 0) {
        const nonce = sendNonceRef.current;
        if (nonce !== null) {
          spacerCollapsedNonceRef.current = nonce;
          maybeRestoreEndPin(nonce);
        }
      }
      if (ownsScroll()) {
        scheduleAdvance();
        return;
      }
      const list = listRef.current;
      if (!list) return;
      const offset = list.getState().scroll;
      // Coalesce like every other scheduled correction here: a burst of
      // resizes must settle on one restore, against the offset captured by
      // the newest of them.
      if (driftFrameRef.current !== null) {
        cancelAnimationFrame(driftFrameRef.current);
      }
      driftFrameRef.current = requestAnimationFrame(() => {
        driftFrameRef.current = null;
        if (ownsScroll()) return;
        const current = listRef.current;
        if (!current) return;
        // Already clamped at the bottom of a now-shorter scroll range: the
        // "drift" is the browser enforcing that range, and restoring would
        // just be undone on the next frame.
        const node = current.getScrollableNode();
        if (
          node &&
          node.scrollHeight > node.clientHeight &&
          node.scrollTop >= node.scrollHeight - node.clientHeight - 1
        ) {
          return;
        }
        const drifted = current.getState().scroll;
        if (drifted !== offset && Math.abs(drifted - offset) <= 2) {
          void current.scrollToOffset({ offset, animated: false });
        }
      });
    },
    [maybeRestoreEndPin, ownsScroll, scheduleAdvance],
  );

  /** The anchored turn is spent — reserved space consumed and glide settled —
   *  so LegendList's own end pin has been handed back for the rest of this
   *  thread. Nonce-scoped: the next send re-takes it. */
  const endPinReleased =
    endPinRestoredNonce !== null && endPinRestoredNonce === sendNonce;

  // The reserved response area. Resolving by `clientNonce` (last match wins)
  // rather than "the last row" is what keeps the anchor on the prompt the
  // reader just sent when queued or control rows follow it.
  const anchoredEndSpace = useMemo<AnchoredEndSpaceConfig | undefined>(() => {
    const anchorIndex = resolveSendAnchorIndex(
      slots,
      anchorClientNonce,
      slotClientNonce,
    );
    if (anchorIndex === null) return undefined;
    return {
      anchorIndex,
      anchorOffset: sendAnchorOffset,
      onReady: handleAnchorReady,
      onSizeChanged: handleAnchorSizeChanged,
    };
  }, [
    anchorClientNonce,
    handleAnchorReady,
    handleAnchorSizeChanged,
    sendAnchorOffset,
    slots,
  ]);

  // LegendList hides its rows until the initial scroll finishes. A new
  // first prompt already starts at the top and the send anchor positions
  // it. Keep the end scroll for history and already-positioned remounts.
  const [initialScrollAtEnd] = useState(
    () => anchoredEndSpace?.anchorIndex !== 0 || positionedRef.current === sendNonce,
  );

  // Whether the glide currently stands in for LegendList's own end pin.
  const glideReplacesPinRef = useRef(false);
  glideReplacesPinRef.current =
    glideFollow && !(anchoredEndSpace && !endPinReleased);

  /** Reveal the live edge: eased while a turn streams, instant otherwise or
   *  when the edge is more than a viewport away (that is a reposition, not
   *  following). */
  const followEnd = (list: LegendListRef) => {
    const node = list.getScrollableNode();
    const gap = node ? node.scrollHeight - node.clientHeight - node.scrollTop : 0;
    if (!glideFollowRef.current || !node || gap > node.clientHeight) {
      tailGlide.cancel();
      void list.scrollToEnd({ animated: false });
      return;
    }
    // Bound to the claim that started it: a newer send or jump re-claims
    // the viewport and this glide stands down.
    const epoch = claimEpochRef.current;
    tailGlide.follow(() => {
      if (!ownsScroll() || claimEpochRef.current !== epoch) return null;
      if (modeRef.current === "free-scrolling") return null;
      const current = listRef.current?.getScrollableNode();
      return current ? current.scrollHeight - current.clientHeight : null;
    });
  };

  // The advance decision. Re-assigned every render so the scheduler always
  // runs the latest closure (the accepted mutable-ref pattern used for the
  // slot cache above). Every guard re-checks that we still own the viewport,
  // so a gesture landing mid-flight wins. In `anchoring-turn` we move by
  // exactly the distance needed to reveal the tail — which is zero while the
  // turn still fits, so the prompt stays parked near the top until the turn
  // actually outgrows the viewport.
  advanceRef.current = () => {
    if (!ownsScroll()) return;
    // A disclosure toggle is settling; the reader's row stays put.
    if (disclosureHoldRef.current) return;
    const list = listRef.current;
    if (!list) return;
    const state = list.getState();
    // The positioning glide owns the viewport until it settles; any advance
    // mid-glide — anchored OR following — would cut the animation to wherever
    // it happened to be. Hoisted above the mode branch because the edge
    // listener can legitimately see "at end" mid-glide, and the follow
    // branch's instant `scrollToEnd` is the harsher of the two cuts.
    if (glideInFlight()) return;
    if (modeRef.current === "anchoring-turn") {
      // A spent anchor hands the tail to the built-in end pin, which also
      // reveals footer growth (the stalled-run controls). While the eased
      // follower stands in for that pin, follow the real end the same way.
      if (endPinReleased && glideFollowRef.current) {
        if (!state.isAtEnd) followEnd(list);
        return;
      }
      const anchorIndex = anchorIndexRef.current;
      // Not measured yet — `onReady` owns the first positioning.
      if (anchorIndex === null) return;
      const metrics = getAnchoredTurnMetrics({
        state,
        anchorIndex,
        anchorOffset: sendAnchorOffset,
      });
      if (!metrics || metrics.scrollDeltaToRevealEnd <= 1) return;
      if (glideFollowRef.current) {
        tailGlide.follow(() => {
          const current = listRef.current;
          const index = anchorIndexRef.current;
          if (!ownsScroll() || modeRef.current !== "anchoring-turn") return null;
          if (!current || index === null) return null;
          return (
            getAnchoredTurnMetrics({
              state: current.getState(),
              anchorIndex: index,
              anchorOffset: sendAnchorOffset,
            })?.targetScrollToRevealEnd ?? null
          );
        });
        return;
      }
      void list.scrollToOffset({
        offset: state.scroll + metrics.scrollDeltaToRevealEnd,
        animated: false,
      });
      return;
    }
    if (modeRef.current !== "following-end") return;
    // Usually LegendList's end pin already did the work. On a retained
    // viewport, however, background growth can leave the old bottom outside
    // its narrow pin threshold. Follow intent is still ours (reader gestures
    // release it above), so recover that missed pin without driving it twice.
    if (!anchoredEndSpace || endPinReleased) {
      if (!state.isAtEnd) followEnd(list);
      return;
    }
    // Without this the reserved blank space would be a scroll target.
    if (!realContentOverflowsViewport(state, sendAnchorOffset)) return;
    followEnd(list);
  };

  // Advance the viewport as the answer streams in.
  useEffect(() => {
    if (!ownsScroll()) return;
    scheduleAdvance();
  }, [anchoredEndSpace, ownsScroll, scheduleAdvance, slots, threadKey]);

  // LegendList can also move the viewport with no data change of ours. A
  // tail-first cold open backfills the older history while the list is still
  // settling its initial scroll, and on a narrow viewport that settle can
  // finish against the tail's old end — parking the reader hundreds of turns
  // up. Follow intent still holds (no gesture has released it), so leaving
  // the edge here is the list's doing: re-pin through the same advance.
  useEffect(() => {
    const state = listRef.current?.getState();
    if (!state) return;
    return state.listen("isNearEnd", (atEnd) => {
      if (atEnd || !ownsScroll() || modeRef.current !== "following-end") return;
      scheduleAdvance();
    });
  }, [ownsScroll, scheduleAdvance, threadKey]);

  // With the end pin handed to the glide, two of its jobs move here: layout
  // growth that arrives with no data change (a highlighted code block, a late
  // image, a footer notice such as the stalled-run controls) schedules the
  // advance, and a reader who scrolls back down to the edge is caught again,
  // as the pin's threshold would have done.
  useEffect(() => {
    const state = listRef.current?.getState();
    if (!state) return;
    const onGrowth = () => {
      if (glideFollowRef.current && ownsScroll()) scheduleAdvance();
    };
    const offGrowth = state.listen("totalSize", onGrowth);
    const offFooter = state.listen("footerSize", onGrowth);
    const offEdge = state.listen("isWithinMaintainScrollAtEndThreshold", (atEdge) => {
      if (!atEdge || !glideReplacesPinRef.current || ownsScroll()) return;
      if (disclosureHoldRef.current) return;
      modeRef.current = "following-end";
      followGenerationRef.current = userScrollGenerationRef.current;
      hideJumpToLatest();
    });
    return () => {
      offGrowth();
      offFooter();
      offEdge();
    };
  }, [hideJumpToLatest, ownsScroll, scheduleAdvance, threadKey]);

  /** The pill is the deliberate way back to the live edge, so it re-claims
   *  follow rather than cancelling it. Animated for the same reason the send
   *  glide is: a long-distance return should read as travel. */
  const handleJumpToLatest = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      // The pill unmounts under the reader's focus. Hand focus to where they
      // will write next (the pane's composer), or on a phone, where opening
      // the keyboard would be a surprise, to the transcript itself.
      const viewport = listRef.current?.getScrollableNode();
      const composer = mobile
        ? null
        : event.currentTarget
            .closest("[data-agent-chat-pane]")
            ?.querySelector<HTMLTextAreaElement>("textarea[data-composer-input]");
      if (composer && !composer.disabled) {
        composer.focus({ preventScroll: true });
      } else if (viewport) {
        if (!viewport.hasAttribute("tabindex")) viewport.tabIndex = -1;
        viewport.focus({ preventScroll: true });
      }
      claimScroll("following-end");
      setShowJumpToLatest(false);
      const list = listRef.current;
      if (!list) return;
      if (prefersReducedMotion()) {
        void list.scrollToEnd({ animated: false });
        return;
      }
      // The list's own animated scroll defers every size correction it
      // meets to the end of the glide, then lands with a jump past the end
      // and a snap back. Instead: a long return cuts instantly to one
      // viewport above the end, lets that stretch measure for a frame, and
      // the eased tail follower glides the rest toward the live end, re-read
      // every frame, so a correction only retargets it.
      const epoch = claimEpochRef.current;
      const glide = () =>
        tailGlide.follow(() => {
          if (claimEpochRef.current !== epoch || !ownsScroll()) return null;
          const current = listRef.current?.getScrollableNode();
          return current ? current.scrollHeight - current.clientHeight : null;
        });
      if (!viewport) {
        void list.scrollToEnd({ animated: true });
        return;
      }
      const viewportHeight = viewport.clientHeight;
      const endOffset = viewport.scrollHeight - viewportHeight;
      if (endOffset - viewport.scrollTop <= viewportHeight) {
        glide();
        return;
      }
      void list.scrollToOffset({
        offset: Math.max(0, endOffset - viewportHeight),
        animated: false,
      });
      requestAnimationFrame(() => requestAnimationFrame(glide));
    },
    [claimScroll, mobile, ownsScroll, tailGlide],
  );

  // Lets the owning pane find this viewport to pin its scroll position
  // while the composer below changes height.
  useEffect(() => {
    listRef.current?.getScrollableNode()?.setAttribute("data-transcript-viewport", "");
  }, []);

  // Publish the native scrollbar's width to CSS as `--transcript-sbw`, which
  // is what keeps the edge-fade mask off the scrollbar's own column (see
  // `WS_FADE_STYLE`). CSS cannot ask how wide a scrollbar is, so it gets
  // measured here: `scrollbar-gutter: stable both-edges` reserves the gutter
  // once per side, so the bar itself is half the offset/client difference.
  // Zero on overlay-scrollbar platforms — nothing is reserved there, and the
  // mask falls back to spanning the full width exactly as it used to.
  // Observed rather than measured once: pane splits and zoom changes both
  // resize the viewport, and a stale width would misplace the seam.
  // Published on the wrapper, not the viewport, so the titlebar scrim (the
  // mask's fallback, a sibling of the viewport) keeps off the bar too.
  useEffect(() => {
    const viewport = listRef.current?.getScrollableNode();
    const wrapper = viewport?.closest<HTMLElement>("[data-transcript-edge-fade]");
    if (!viewport || !wrapper) return;
    const sync = () => {
      const bar = Math.max(0, (viewport.offsetWidth - viewport.clientWidth) / 2);
      wrapper.style.setProperty("--transcript-sbw", `${bar}px`);
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  // "Reading back": publish when the reader leaves the live edge, independent
  // of the compositor's mask and the always-opaque docked controls.
  // Deliberately NOT `isNearEnd` (half a viewport), which is tuned for the
  // jump pill. A raw distance-from-bottom read is also immune to the anchored-send
  // end space, which inflates `scrollHeight` without the reader moving.
  useEffect(() => {
    if (!onReadingBackChange) return;
    const viewport = listRef.current?.getScrollableNode();
    if (!viewport) return;
    let last: boolean | null = null;
    const sync = () => {
      const next = isReadingBack(viewport);
      if (next === last) return;
      last = next;
      onReadingBackChange(next);
    };
    sync();
    viewport.addEventListener("scroll", sync, { passive: true });
    // The distance also changes when the content or the box resizes, with no
    // scroll event: a streaming reply growing below a parked reader has to
    // report leaving the live edge the same way scrolling up does.
    const observer = new ResizeObserver(sync);
    observer.observe(viewport);
    return () => {
      viewport.removeEventListener("scroll", sync);
      observer.disconnect();
      onReadingBackChange(false);
    };
  }, [onReadingBackChange, threadKey]);

  const subagentNavigation = useMemo(
    () => ({ open: onEnterSubagent, jump: subagentJumpRequest }),
    [onEnterSubagent, subagentJumpRequest],
  );
  useEffect(() => {
    if (subagentJumpRequest?.subagentId) keepWorkLogOpen(subagentJumpRequest.cardId, true);
  }, [keepWorkLogOpen, subagentJumpRequest]);

  const subagentTargetIndex = useMemo(() => {
    const cardId = subagentJumpRequest?.cardId;
    if (!cardId) return -1;
    return slots.findIndex(
      (slot) =>
        (slot.body.kind === "activity" &&
          slot.body.items.some((entry) => entry.id === cardId)) ||
        (slot.body.kind === "item" && slot.body.item.id === cardId),
    );
  }, [slots, subagentJumpRequest?.cardId]);

  const conversationSearchTargetIndex = useMemo(() => {
    if (!conversationSearchJumpRequest) return -1;
    return resolveConversationSearchTargetIndex(
      slots,
      conversationSearchJumpRequest,
    );
  }, [conversationSearchJumpRequest, slots]);

  useEffect(() => {
    if (!subagentJumpRequest || subagentTargetIndex < 0) return;
    // Jumping to a card is deliberate navigation away from the live tail:
    // release follow so an in-flight turn does not drag the reader back.
    cancelFollowForUserNavigation();
    let cancelled = false;
    let timer: number | undefined;
    let frame: number | undefined;
    let highlightedCard: HTMLElement | null = null;
    void listRef.current
      ?.scrollToIndex({
        index: subagentTargetIndex,
        animated: false,
        viewPosition: 0,
        viewOffset: 16 + topInsetRef.current,
      })
      .then(() => {
        if (cancelled) return;
        frame = requestAnimationFrame(() => {
          const row = listRef.current?.getState().elementAtIndex(subagentTargetIndex) as HTMLElement | undefined;
          const targetId = subagentJumpRequest.subagentId;
          const button = targetId && row
            ? Array.from(row.querySelectorAll<HTMLButtonElement>("[data-subagent-id]"))
                .find((element) => element.dataset.subagentId === targetId)
            : undefined;
          const card = button ?? row?.querySelector<HTMLElement>("[data-subagent-card]") ?? row;
          if (!card) return;
          if (button) {
            button.scrollIntoView?.({ block: "nearest" });
            button.focus({ preventScroll: true });
          }
          card.classList.add("subagent-card-highlight");
          highlightedCard = card;
          timer = window.setTimeout(
            () => {
              card.classList.remove("subagent-card-highlight");
              highlightedCard = null;
            },
            1100,
          );
        });
      });
    return () => {
      cancelled = true;
      if (frame != null) cancelAnimationFrame(frame);
      if (timer != null) window.clearTimeout(timer);
      highlightedCard?.classList.remove("subagent-card-highlight");
    };
  }, [cancelFollowForUserNavigation, subagentJumpRequest, subagentTargetIndex]);

  useEffect(() => {
    if (!conversationSearchJumpRequest || conversationSearchTargetIndex < 0) return;
    cancelFollowForUserNavigation();
    let cancelled = false;
    let frame: number | undefined;
    let timer: number | undefined;
    let highlightedRow: HTMLElement | null = null;
    const nonce = conversationSearchJumpRequest.nonce;
    void listRef.current
      ?.scrollToIndex({
        index: conversationSearchTargetIndex,
        animated: !prefersReducedMotion(),
        viewPosition: 0,
        viewOffset: 28 + topInsetRef.current,
      })
      .then(() => {
        if (cancelled) return;
        frame = requestAnimationFrame(() => {
          if (cancelled) return;
          const row = listRef.current
            ?.getState()
            .elementAtIndex(conversationSearchTargetIndex);
          if (row instanceof HTMLElement) {
            row.classList.add("conversation-search-highlight");
            highlightedRow = row;
            if (conversationSearchJumpRequest.pendingInput) {
              row.tabIndex = -1;
              row.focus({ preventScroll: true });
            }
          }
          timer = window.setTimeout(() => {
            highlightedRow?.classList.remove("conversation-search-highlight");
            highlightedRow = null;
            onConversationSearchJumpHandled?.(nonce);
          }, 1200);
        });
      });
    return () => {
      cancelled = true;
      if (frame != null) cancelAnimationFrame(frame);
      if (timer != null) window.clearTimeout(timer);
      highlightedRow?.classList.remove("conversation-search-highlight");
    };
  }, [
    cancelFollowForUserNavigation,
    conversationSearchJumpRequest,
    conversationSearchTargetIndex,
    onConversationSearchJumpHandled,
  ]);

  const messageJumpTargetIndex = useMemo(() => {
    if (!messageJumpRequest) return -1;
    const { itemId, turnId } = messageJumpRequest;
    const exact = slots.findIndex(
      (slot) => slot.body.kind === "item" && slot.body.item.id === itemId,
    );
    if (exact >= 0 || !turnId) return exact;
    return slots.findIndex(
      (slot) => slot.body.kind === "turn_fold" && slot.body.turnId === turnId,
    );
  }, [slots, messageJumpRequest]);

  useEffect(() => {
    if (!messageJumpRequest || messageJumpTargetIndex < 0) return;
    cancelFollowForUserNavigation();
    let cancelled = false;
    let frame: number | undefined;
    let timer: number | undefined;
    let highlightedRow: HTMLElement | null = null;
    void listRef.current
      ?.scrollToIndex({
        index: messageJumpTargetIndex,
        animated: !prefersReducedMotion(),
        viewPosition: 0,
        viewOffset: 28 + topInsetRef.current,
      })
      .then(() => {
        if (cancelled) return;
        frame = requestAnimationFrame(() => {
          if (cancelled) return;
          const row = listRef.current
            ?.getState()
            .elementAtIndex(messageJumpTargetIndex);
          if (!(row instanceof HTMLElement)) return;
          row.classList.add("conversation-search-highlight");
          highlightedRow = row;
          timer = window.setTimeout(() => {
            row.classList.remove("conversation-search-highlight");
            highlightedRow = null;
          }, 1200);
        });
      });
    return () => {
      cancelled = true;
      if (frame != null) cancelAnimationFrame(frame);
      if (timer != null) window.clearTimeout(timer);
      highlightedRow?.classList.remove("conversation-search-highlight");
    };
    // Keyed on the request, not the index: a transcript that grows while
    // the jump is animating must not re-run the scroll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cancelFollowForUserNavigation, messageJumpRequest]);

  // The same frozen [] while no plugin renders tools, so rows don't re-render.
  const pluginToolRenderers = useContributions(TOOL_RENDERER_AREA);
  const lastTurnBoundaryId = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index--) {
      const item = messages[index];
      if (item.kind === "turn_ended" || item.kind === "context_handoff" ||
          (item.kind === "user_message" && !item.queued)) {
        return item.id;
      }
    }
    return null;
  }, [messages]);
  const renderItem = useCallback(
    ({ item: slot }: { item: TranscriptSlot }) => (
      <div className={CHAT_COLUMN}>
        <SlotRowMemo
          slot={slot}
          approval={
            slot.body.kind === "item"
              ? lookupApproval(slot.body.item, requestsById)
              : null
          }
          subagentName={
            slot.body.kind === "item"
              ? subagentNameFor(slot.body.item, subagentNames)
              : null
          }
          workspaceId={workspaceId}
          threadKey={!streaming && slot.body.kind === "item" && slot.body.item.id === lastTurnBoundaryId
            ? threadKey
            : null}
          cwd={cwd}
          onShowTurnDiff={threadKey ? showTurnDiff : undefined}
          referenceCwd={referenceCwdByMessageId.get(slot.messageId)}
          referencePaths={referencePathsByMessageId.get(slot.messageId)}
          onRespondToRequest={onRespondToRequest}
          onAcceptPlan={onAcceptPlan}
          onRejectPlan={onRejectPlan}
          onCancelQueued={onCancelQueued}
          onSendQueuedNow={onSendQueuedNow}
          onSteerQueued={onSteerQueued}
          turnCheckpointByNonce={turnCheckpointByNonce}
          onRevertTurn={onRevertTurn}
          revertingTurnIndex={revertingTurnIndex}
          onToggleTurnFold={toggleTurnFold}
          onKeepWorkLogOpen={keepWorkLogOpen}
          pluginToolRenderers={pluginToolRenderers}
        />
      </div>
    ),
    [
      onAcceptPlan,
      onCancelQueued,
      onRejectPlan,
      onRespondToRequest,
      onSendQueuedNow,
  onSteerQueued,
      onRevertTurn,
      requestsById,
      referenceCwdByMessageId,
      referencePathsByMessageId,
      revertingTurnIndex,
      subagentNames,
      toggleTurnFold,
      keepWorkLogOpen,
      turnCheckpointByNonce,
      workspaceId,
      cwd,
      threadKey,
      streaming,
      lastTurnBoundaryId,
      showTurnDiff,
      pluginToolRenderers,
    ],
  );

  // Stable element identity: LegendList re-mounts / re-lays-out the header
  // when this prop changes, so it must not be rebuilt on unrelated renders.
  const listHeader = useMemo(
    () => (
      // The top of the thread starts clear of any chrome floating over the
      // viewport; scrolling then carries it underneath.
      <div className={CHAT_COLUMN} style={{ paddingTop: 26 + topInset }}>
        <SessionStartMarker startedAt={sessionStartedAt} />
      </div>
    ),
    [sessionStartedAt, topInset],
  );

  // The composer region is an overlay pinned to the bottom of the pane, so
  // the transcript's own scrollable content has to reserve that height —
  // otherwise the last rows can never be scrolled out from under it. The
  // height is published as `--composer-overlay-height` by the owning pane;
  // the fallback keeps standalone hosts (and tests) on the old geometry.
  const listFooter = useMemo(
    () => (
      <div
        className={CHAT_COLUMN}
        style={{
          paddingBottom:
            "calc(30px + var(--composer-overlay-height, 0px))",
        }}
      >
        <ChildOriginMarker />
        <ChatForkMarker messages={ordered} />
        {showStalled && (
          <div className="mt-3.25">
            <RunStalledNotice
              silentForSecs={stalled.silentForSecs}
              onStop={onStop}
              onKeepWaiting={keepWaiting}
            />
          </div>
        )}
        {showLiveMarker && (compacting || !showStalled) && (
          <div className="mt-3.25">
            <StreamingMarker messages={ordered} compacting={compacting} workspaceId={workspaceId} />
          </div>
        )}
        {interrupted && !streaming && (
          <div className="mt-3.25">
            <RunInterruptedDivider />
          </div>
        )}
      </div>
    ),
    [compacting, interrupted, keepWaiting, onStop, ordered, showLiveMarker, showStalled, stalled, streaming, workspaceId],
  );

  return (
    <SubagentNavigationContext.Provider value={subagentNavigation}>
    <ChatFileLinkContext.Provider value={fileLinkContext}>
      <div
        className="group/transcript-list @container/transcript relative size-full min-h-0 overflow-hidden"
        data-transcript-edge-fade={fadeEnabled ? "on" : "off"}
        data-provider={provider ?? undefined}
      >
      {/* Without the edge mask (compatibility renderer), text under the
          floating titlebar is dissolved by a background scrim instead, the
          same clear-then-fade shape as the mask's top edge. Above the list,
          below the trail (z-20). */}
      {!fadeEnabled && topInset > 0 && (
        <div
          aria-hidden
          data-testid="transcript-titlebar-scrim"
          className="pointer-events-none absolute left-0 top-0 z-10"
          style={TITLEBAR_SCRIM_STYLE}
        />
      )}
      {!mobile && (
        <MessageTrail
          slots={slots}
          listRef={listRef}
          topInset={topInset}
          onNavigate={cancelFollowForUserNavigation}
        />
      )}
      <LegendList<TranscriptSlot>
        ref={listRef}
        data={slots}
        keyExtractor={transcriptSlotKey}
        getItemType={transcriptSlotType}
        itemsAreEqual={transcriptSlotsAreEqual}
        renderItem={renderItem}
        // Rows also depend on pane-owned callbacks/context, not only slot data.
        // A retained list can receive fresh owners with the same messages.
        extraData={renderItem}
        estimatedItemSize={112}
        estimatedHeaderSize={48}
        // More than a viewport plus a PageUp step, so rows are measured
        // before they scroll into view instead of correcting mid-scroll.
        drawDistance={1000}
        recycleItems={false}
        alwaysRender={
          alwaysRenderKeys.length > 0 ? { keys: alwaysRenderKeys } : undefined
        }
        initialScrollAtEnd={initialScrollAtEnd}
        anchoredEndSpace={anchoredEndSpace}
        // Follow-the-tail and anchor-the-new-turn are two different targets
        // for the same viewport, so they must not both be live. While an
        // anchor is reserving response space, the effect above is the sole
        // driver — otherwise the built-in end pin would immediately yank the
        // freshly parked prompt off the top of the screen. That hand-off is
        // bounded to the anchored turn: once the reply has consumed the whole
        // reserved space AND the glide has settled, there is nothing left to
        // yank and the pin comes back, so item/footer layout growth the
        // anchor does not model (a late-loading image) still reveals the tail
        // for the rest of the thread's life.
        // The eased follower and a settling disclosure toggle take the end pin
        // the same way (see `glideFollow` and `disclosureHoldRef`).
        maintainScrollAtEnd={
          (anchoredEndSpace && !endPinReleased) || glideFollow || disclosureHold
            ? false
            : MAINTAIN_SCROLL_AT_END
        }
        maintainScrollAtEndThreshold={0.03}
        // `size`: a row resizing above the viewport (a re-measured history
        // row, a code block finishing its highlight) shifts the rows below
        // it, and the list compensates so the text being read stays put.
        maintainVisibleContentPosition={MAINTAIN_VISIBLE_CONTENT_POSITION}
        aria-busy={showThinking || undefined}
        data-slot="transcript-list"
        // `scrollbar-gutter: stable both-edges` (not plain `stable`):
        // reserving the gutter on one side only would shrink the box the
        // centered CHAT_COLUMN rows are measured against, sliding the whole
        // transcript half a scrollbar to the left of the composer, which
        // sits outside this scroller. Both edges keeps the column
        // concentric with the pane, so transcript and composer share the
        // same rails (see chat/chat-column.ts).
        // `thin-scrollbar`: the bar sits against the right panel's resize
        // seam, and the platform's wide default read as a second divider.
        className="thin-scrollbar h-full min-h-0 overflow-x-hidden overscroll-y-contain [overflow-anchor:none] [scrollbar-gutter:stable_both-edges]"
        style={fadeEnabled ? WS_FADE_STYLE : undefined}
        ListHeaderComponent={listHeader}
        ListFooterComponent={listFooter}
      />
      {jumpPillMounted && (
        <Button
          type="button"
          onClick={handleJumpToLatest}
          data-state={showJumpToLatest ? "open" : "closed"}
          // Leaving: out of the tab order and the accessibility tree while
          // it fades, so nothing can land on it.
          inert={!showJumpToLatest}
          aria-hidden={showJumpToLatest ? undefined : true}
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget && !showJumpToLatest) {
              setJumpPillMounted(false);
            }
          }}
          variant="secondary"
          size="sm"
          // Clears the composer overlay: the transcript now runs the full
          // height of the pane with the composer floating over its bottom,
          // so a fixed `bottom-4` would park the pill behind the pill-shaped
          // composer it exists to escape.
          style={{
            bottom: "calc(1rem + var(--composer-overlay-height, 0px))",
          }}
          className={cn(
            "absolute left-1/2 z-10 w-auto -translate-x-1/2 rounded-full bg-popover font-semibold shadow-float ease-out hover:bg-popover hover:text-foreground data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:slide-in-from-bottom-2 data-[state=open]:duration-150 data-[state=closed]:pointer-events-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-bottom-1 data-[state=closed]:duration-100",
            approvalPending ? "text-needs-you" : "text-muted-foreground",
          )}
        >
          {/* Approvals render at the live edge, so off the edge means the
              waiting card is below the viewport. */}
          {approvalPending ? "Approval needed" : "Jump to latest"}
          <ArrowDown className="size-3.5" aria-hidden />
        </Button>
      )}
      </div>
      {threadKey && turnDiff ? (
        <TurnDiffDialog
          open={turnDiff.open}
          onOpenChange={(open) => setTurnDiff((current) => current && { ...current, open })}
          threadId={threadKey}
          turnId={turnDiff.turnId}
          workspaceId={workspaceId}
          returnFocusRef={turnDiffTriggerRef}
        />
      ) : null}
    </ChatFileLinkContext.Provider>
    </SubagentNavigationContext.Provider>
  );
});

/** Trailing debounce before the "Jump to latest" pill is allowed to appear.
 *  Long enough to cover mount and layout settling, short enough that a reader
 *  who scrolls up gets the affordance without noticing the wait. Hiding is
 *  always immediate — an unwanted pill is worse than a late one. */
const JUMP_PILL_SHOW_DELAY_MS = 150;

/** How long "Keep waiting" holds the stall notice back. Matches the backend
 *  watchdog's `STALL_THRESHOLD` (commands/agent_chat.rs), so the notice
 *  returns after the same silence that raised it the first time. */
const STALL_THRESHOLD_SECS = 600;

/** Keys a browser scrolls a focused scroller with. */
const SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

/** Focused controls that consume Space as activation instead of scrolling. */
const SPACE_ACTIVATED_CONTROLS =
  "button, summary, [role='button'], [role='checkbox'], [role='switch'], [role='tab'], [role='menuitem'], [role='option'], [role='radio']";

/** Frames the anchor positioner will wait for the list ref to exist before
 *  giving up. A frame budget, not a fixed timeout: it cannot assume layout
 *  completes in N milliseconds on a given machine. */
const ANCHOR_POSITION_ATTEMPTS = 12;

/** Upper bound on the positioning glide before the settle handshake gives up
 *  waiting for `scrollend` — the event is not implemented everywhere this
 *  webview runs, and a glide that covers no distance may never emit one. */
const SEND_ANCHOR_SETTLE_FALLBACK_MS = 750;

/** How close to the intended landing offset a `scrollend` has to be before it
 *  counts as "this glide finished". Wide enough to absorb sub-pixel rounding
 *  in the platform's smooth-scroll implementation, tight enough that an
 *  unrelated animated scroll cannot pass for the anchor's. */
const SEND_ANCHOR_SETTLE_TOLERANCE_PX = 4;

/** Correlate a `scrollend` with the anchor glide: did the viewport actually
 *  land where `scrollToIndex({ viewPosition: 0, viewOffset })` was aiming?
 *  Clamped against the scroller's real maximum, because a target past the end
 *  of the scroll range legitimately lands short. Falls back to trusting the
 *  event when nothing is measurable (an unmeasured row, a list double with no
 *  layout) rather than stalling the handshake on the fallback timer. */
function landedOnAnchorTarget(
  list: LegendListRef | null,
  anchorIndex: number,
  anchorOffset: number,
): boolean {
  if (!list) return true;
  const state = list.getState();
  const target = getSendAnchorTargetOffset(state, anchorIndex, anchorOffset);
  if (target === null) return true;
  const node = list.getScrollableNode();
  const maxScroll =
    node && node.scrollHeight > node.clientHeight
      ? node.scrollHeight - node.clientHeight
      : null;
  const reachable = maxScroll === null ? target : Math.min(target, maxScroll);
  return Math.abs(state.scroll - reachable) <= SEND_ANCHOR_SETTLE_TOLERANCE_PX;
}

/** Smooth scrolling is a comfort feature, not a contract — readers who ask
 *  the platform for reduced motion get the instant placement instead. */
function prefersReducedMotion(): boolean {
  if (document.documentElement.classList.contains("reduce-motion")) return true;
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** How long a disclosure toggle holds the viewport: the 150ms open/collapse
 *  plus a few frames for the list to measure the row at its new height. */
const DISCLOSURE_SETTLE_MS = 400;

/** How much of a freshly opened disclosure's body must sit above the
 *  composer overlay; less than this and the opening glides to show it. */
const DISCLOSURE_REVEAL_PX = 96;

/** How long the eased follower keeps the tail after a turn stops streaming. */
const TAIL_GLIDE_LINGER_MS = 600;

const MAINTAIN_VISIBLE_CONTENT_POSITION = { data: true, size: true } as const;

/** Hoisted so a re-render never hands LegendList a fresh config object. */
const MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: {
    dataChange: true,
    footerLayout: true,
    itemLayout: true,
    layout: true,
  },
} as const;

/** The optimistic-send correlation token of a slot's user bubble, if it has
 *  one. Everything else in the transcript is unanchorable by construction. */
function slotClientNonce(slot: TranscriptSlot): string | null {
  if (slot.body.kind !== "item") return null;
  const item = slot.body.item;
  return item.kind === "user_message" ? item.clientNonce ?? null : null;
}

/** Viewport edge fade (design `wsFade`): dissolve content at the top/bottom
 *  of the scroll surface. A mask, not an overlay, so it works over any
 *  background. The installed shadcn build ships no `scroll-fade` utility,
 *  so this is applied inline.
 *
 *  On by default wherever the webview is composited — including Linux
 *  WebKitGTK, which runs accelerated again (issue #129, see
 *  `transcript-fade.ts`). It switches itself off when the backend reports the
 *  compatibility (CPU) renderer, where the mask forces a full-viewport
 *  re-rasterization on every scroll frame, and the `codemux:transcript-fade`
 *  localStorage override still forces it either way.
 *
 *  Two layers, because a mask composites the element's WHOLE rendering and a
 *  scroll container renders its native scrollbar. A single full-width fade
 *  therefore dissolved the top 26px and bottom 20px of the scrollbar too, so
 *  the thumb never visibly landed at either end and a fully-scrolled
 *  transcript still read as having somewhere left to go. Layer 1 is the fade,
 *  sized to stop short of the bar; layer 2 is an opaque strip over the bar's
 *  own column (layers composite additively, so the strip wins there). */
const WS_FADE_MASK_IMAGE =
  "linear-gradient(to bottom, transparent 0, transparent var(--transcript-top-clear, 0px), #000 calc(var(--transcript-top-clear, 0px) + var(--transcript-top-fade, 26px)), #000 calc(100% - var(--composer-overlay-height, 0px) - 28px), transparent calc(100% - var(--composer-overlay-height, 0px) - 4px)), linear-gradient(#000, #000)";
const WS_FADE_MASK_SIZE =
  "calc(100% - var(--transcript-sbw, 0px)) 100%, var(--transcript-sbw, 0px) 100%";
const WS_FADE_MASK_POSITION = "left top, right top";

/** The compatibility-renderer stand-in for the mask's top edge: the same
 *  clear zone and fade, read from the same variables (set under the
 *  titlebar in globals.css), and kept off the scrollbar's column. */
const TITLEBAR_SCRIM_STYLE: CSSProperties = {
  right: "var(--transcript-sbw, 0px)",
  height: "calc(var(--transcript-top-clear, 0px) + var(--transcript-top-fade, 26px))",
  backgroundImage:
    "linear-gradient(to bottom, var(--background) var(--transcript-top-clear, 0px), transparent 100%)",
};

const WS_FADE_STYLE: CSSProperties = {
  maskImage: WS_FADE_MASK_IMAGE,
  maskSize: WS_FADE_MASK_SIZE,
  maskPosition: WS_FADE_MASK_POSITION,
  maskRepeat: "no-repeat",
  WebkitMaskImage: WS_FADE_MASK_IMAGE,
  WebkitMaskSize: WS_FADE_MASK_SIZE,
  WebkitMaskPosition: WS_FADE_MASK_POSITION,
  WebkitMaskRepeat: "no-repeat",
};

/** Whether a rendered slot body carries the item with `id`. */
function slotBodyContains(body: SlotBody, id: string): boolean {
  switch (body.kind) {
    case "item":
      return body.item.id === id;
    case "activity":
      return body.items.some((entry) => entry.id === id);
    case "delegation":
      return body.entries.some(
        (entry) => entry.call?.id === id || entry.view?.id === id,
      );
    case "suggested_tasks":
      return body.call.id === id || body.views.some((view) => view?.id === id);
    case "turn_fold":
      return false;
  }
}

/** Amber "no activity" notice shown at the tail of a silently-stalled
 *  mid-turn run (issue #154). Advisory only — the run may still be alive
 *  (a long quiet tool call), so the copy hedges and offers both answers:
 *  stop the run, or keep waiting. Uses design tokens only. */
function RunStalledNotice({
  silentForSecs,
  onStop,
  onKeepWaiting,
}: {
  silentForSecs: number;
  onStop?: () => void;
  onKeepWaiting: () => void;
}) {
  const minutes = Math.max(1, Math.floor(silentForSecs / 60));
  return (
    <div
      role="status"
      data-testid="run-stalled-notice"
      className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-body-sm text-foreground"
    >
      <TriangleAlert className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1">
        No activity for {minutes}m — the agent may have stopped.
      </span>
      <span className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          variant="secondary"
          size="xs"
          onClick={onKeepWaiting}
        >
          Keep waiting
        </Button>
        {onStop && (
          <Button type="button" variant="outline" size="xs" onClick={onStop}>
            Stop
          </Button>
        )}
      </span>
    </div>
  );
}

/** "Run interrupted" tail divider — clones the SessionStartMarker hairline
 *  pattern with an amber (warning-token) label. Shown when the last run
 *  died without cleanly settling and no turn is in flight. */
function RunInterruptedDivider() {
  return (
    <Marker
      variant="separator"
      data-testid="run-interrupted-divider"
      className="text-label text-muted-foreground before:bg-line after:bg-line"
    >
      <MarkerIcon className="size-3.5">
        <CirclePause />
      </MarkerIcon>
      <MarkerContent className="font-medium">Run interrupted</MarkerContent>
    </Marker>
  );
}

/** A turn the backend sent on its own: once a usage limit reset, or after
 *  the app restarted mid-run. Same hairline as the session-start marker;
 *  the label discloses the full text. */
/** Historical wake text is display data, never evidence of its sender. */
function LegacyDelegationResult({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const body = text.replace(/^\[Codemux: delegated task results\]\s*/, "")
    .replace(/^Codemux posted this message, not the user\.[^\n]*\s*/, "").trim();
  const tasks = [...body.matchAll(/<task\b([^>]*)>([\s\S]*?)<\/task>/g)].flatMap((task) => {
    const report = task[2].match(/<report>([\s\S]*?)<\/report>/);

    const decode = (value: string) => value.replace(/&(amp|lt|gt|quot|apos);/g, (_, entity: string) =>
      ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[entity] ?? entity);
    return [{ title: decode(task[1].match(/\btitle="([^"]*)"/)?.[1] ?? ""), report: decode(report?.[1] ?? task[2].replace(/<brief>[\s\S]*?<\/brief>/g, "")).trim() }];
  });
  return (
    <div data-testid="legacy-delegation-result-row" className="px-2 py-1.5 text-caption text-muted-foreground">
      <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className="inline-flex items-center gap-1.5 rounded-sm hover:text-foreground focus-visible:outline-ring">
        Delegated results
        <ChevronDown className={cn("size-3 transition-transform duration-150", open && "rotate-180")} aria-hidden />
      </button>
      {open && <div data-testid="legacy-delegation-report" className="mt-2 max-h-80 overflow-y-auto select-text whitespace-pre-wrap break-words text-body-sm">
        {tasks.length ? <ul className="space-y-3">{tasks.map((task, index) => <li key={index}>
          {task.title && <p className="font-medium text-foreground">{task.title}</p>}
          <p>{task.report}</p>
        </li>)}</ul> : body}
      </div>}
    </div>
  );
}

function AutoResumedTurnDivider({ text, label }: { text: string; label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-testid="auto-resume-divider">
      <button
        type="button"
        aria-expanded={open}
        title={text}
        onClick={() => setOpen((cur) => !cur)}
        className="group flex w-full items-center gap-3 rounded-sm text-subtle-foreground outline-none transition-colors duration-150 hover:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
      >
        <span className="h-px flex-1 bg-line" />
        <span className="inline-flex items-center gap-1.5 text-label font-medium">
          <RotateCw className="size-3 shrink-0" aria-hidden />
          {label}
          <ChevronDown
            className={cn(
              "size-3 shrink-0 opacity-60 transition-transform duration-150",
              open && "rotate-180",
            )}
            aria-hidden
          />
        </span>
        <span className="h-px flex-1 bg-line" />
      </button>
      {open && (
        <p
          data-testid="auto-resume-divider-text"
          className="mx-auto mt-2 max-w-140 select-text whitespace-pre-wrap break-words text-center text-body-sm text-muted-foreground"
        >
          {text}
        </p>
      )}
    </div>
  );
}

function SessionStartMarker({ startedAt }: { startedAt?: number }) {
  return (
    <Marker
      variant="separator"
      className="text-label font-medium text-subtle-foreground before:bg-line after:bg-line"
    >
      <MarkerContent>{formatSessionStart(startedAt)}</MarkerContent>
    </Marker>
  );
}

function formatSessionStart(startedAt?: number): string {
  if (startedAt == null) return "Session started";
  const d = new Date(startedAt);
  const time = d.toLocaleTimeString(
    [],
    withTimeFormat({ hour: "2-digit", minute: "2-digit" }),
  );
  const sameDay = d.toDateString() === new Date().toDateString();
  const datePart = sameDay
    ? "Today"
    : d.toLocaleDateString([], { month: "short", day: "numeric" });
  return `${datePart} · ${time}`;
}

/** The originating subagent's display name for a bubbled approval request
 *  (null for ordinary parent requests / non-request rows). */
function subagentNameFor(
  item: ChatViewItem,
  subagentNames: Map<string, string>,
): string | null {
  if (item.kind !== "permission_request" || !item.subagent_id) return null;
  return subagentNames.get(item.subagent_id) ?? "subagent";
}

/** Module scope, not a per-render closure: LegendList keys, type buckets and
 *  identity comparisons are pure functions of the slot, and a fresh closure
 *  each render invalidates the list's own memoization for no reason. */
function transcriptSlotKey(slot: TranscriptSlot): string {
  return slot.key;
}

/** The row-identity contract that pairs with `reuseTranscriptSlots`: an
 *  untouched slot keeps its object identity across rebuilds, so reference
 *  equality is exactly "this row did not change". */
function transcriptSlotsAreEqual(
  previous: TranscriptSlot,
  item: TranscriptSlot,
): boolean {
  return previous === item;
}

/** Stable row type lets LegendList keep separate measured-size averages. */
function transcriptSlotType(slot: TranscriptSlot): string {
  if (slot.body.kind === "activity") return "activity";
  if (slot.body.kind === "turn_fold") return "turn_fold";
  if (slot.body.kind === "delegation") return "delegation";
  if (slot.body.kind === "suggested_tasks") return "suggested_tasks";
  return slot.body.item.kind;
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

function ItemRow({
  item,
  commentary,
  turnLive = false,
  approval,
  subagentName,
  onRespondToRequest,
  onAcceptPlan,
  onRejectPlan,
  onCancelQueued,
  onSendQueuedNow,
  onSteerQueued,
  turnCheckpointByNonce,
  onRevertTurn,
  revertingTurnIndex,
  workspaceId,
  threadKey,
  cwd,
  referenceCwd,
  referencePaths,
  pluginToolRenderers: _pluginToolRenderers,
}: {
  /** Snapshot of `transcript.toolRenderer`: not read here (the lookup is
   *  imperative), but a new value breaks this leaf's memo so a mounted tool
   *  card switches to or from a plugin renderer when one is toggled. */
  pluginToolRenderers?: readonly unknown[];
  item: ChatViewItem;
  commentary?: boolean;
  /** The item's turn is still running; gates a tool card's live timer. */
  turnLive?: boolean;
  approval: PermissionRequestItem | null;
  subagentName: string | null;
  onRespondToRequest: (requestId: string, decision: ApprovalDecision) => void;
  onAcceptPlan: (requestId: string) => void | Promise<void>;
  onRejectPlan: (requestId: string) => void | Promise<void>;
  onCancelQueued?: (queuedId: string, text: string) => void;
  onSendQueuedNow?: (queuedId: string) => void;
  onSteerQueued?: (queuedId: string) => void;
  turnCheckpointByNonce?: ReadonlyMap<string, AgentChatTurnCheckpointRecord>;
  onRevertTurn?: (turnIndex: number) => void;
  revertingTurnIndex?: number | null;
  workspaceId?: string | null;
  threadKey?: string | null;
  cwd?: string | null;
  referenceCwd?: string | null;
  referencePaths?: readonly string[];
}) {
  const requestId =
    item.kind === "tool_call"
      ? item.approval_request_id
      : item.kind === "permission_request"
        ? item.request_id
        : item.kind === "workflow_run"
          ? item.approvalRequestId
          : null;
  const handleDecide = useCallback(
    (decision: ApprovalDecision) => {
      if (requestId) onRespondToRequest(requestId, decision);
    },
    [requestId, onRespondToRequest],
  );
  const handleAcceptPlan = useCallback(() => {
    if (item.kind === "permission_request") return onAcceptPlan(item.request_id);
  }, [item, onAcceptPlan]);
  const handleRejectPlan = useCallback(() => {
    if (item.kind === "permission_request") return onRejectPlan(item.request_id);
  }, [item, onRejectPlan]);

  // The backend's automatic resume after a usage limit is not something
  // the user typed: a quiet divider marks it, the text stays one click away.
  if (item.kind === "user_message" && !item.queued && isAutoResumeText(item.text)) {
    return (
      <AutoResumedTurnDivider
        text={item.text}
        label="Resumed automatically after usage limit reset"
      />
    );
  }
  // Same for the resume of a run the app stopped mid-turn.
  if (item.kind === "user_message" && !item.queued && isRestartResumeText(item.text)) {
    return <AutoResumedTurnDivider text={item.text} label="Resumed after restart" />;
  }

  if (item.kind === "user_message" && !item.queued && !item.notification && isDelegationResultsMessage(item)) {
    return <LegacyDelegationResult text={item.text} />;
  }

  // Likewise the round of delegated-task reports Codemux posts back.
  if (
    item.kind === "user_message" &&
    !item.queued &&
    item.notification != null && ["delegated_task", "remote_task", "subagent"].includes(item.notification.source.kind)
  ) {
    return <SubagentNotificationRow notification={item.notification!} timestamp={item.created_at} />;
  }

  if (item.kind === "context_handoff") {
    return <ContextHandoffDivider />;
  }

  if (item.kind === "provider_switch") {
    return <ProviderSwitchDivider item={item} />;
  }

  if (item.kind === "user_message") {
    const checkpoint = item.clientNonce
      ? turnCheckpointByNonce?.get(item.clientNonce)
      : undefined;
    return (
      <UserMessage
        item={item}
        onCancelQueued={onCancelQueued}
        onSendQueuedNow={onSendQueuedNow}
          onSteerQueued={onSteerQueued}
        onRevert={
          checkpoint && onRevertTurn
            ? () => onRevertTurn(checkpoint.turn_index)
            : undefined
        }
        reverting={checkpoint?.turn_index === revertingTurnIndex}
      />
    );
  }

  // Subagent runs render inside activity slots before this leaf. Keep the
  // exhaustive fallback inert in case a hand-built slot reaches this layer.
  if (item.kind === "subagent_run") {
    return null;
  }

  if (item.kind === "remote_task") {
    return <RemoteTaskRow task={item.task} />;
  }

  if (item.kind === "chat_workflow") {
    return <ChatWorkflowCard runId={item.runId} workspaceId={item.workspaceId} threadId={item.threadId} />;
  }

  // Same full-width, no-gutter treatment for a Workflow tool run.
  if (item.kind === "workflow_run") {
    return (
      <WorkflowRunCard
        item={item}
        approval={approval}
        onDecide={handleDecide}
        workspaceId={workspaceId}
      />
    );
  }

  return renderAssistantBody(item, {
    commentary,
    turnLive,
    approval,
    subagentName,
    workspaceId,
    threadKey,
    cwd,
    referenceCwd,
    referencePaths,
    handleDecide,
    handleAcceptPlan,
    handleRejectPlan,
  });
}

function renderAssistantBody(
  item: Exclude<ChatViewItem, { kind: "user_message" }>,
  handlers: {
    commentary?: boolean;
    turnLive: boolean;
    approval: PermissionRequestItem | null;
    subagentName: string | null;
    workspaceId?: string | null;
    threadKey?: string | null;
    cwd?: string | null;
    referenceCwd?: string | null;
    referencePaths?: readonly string[];
    handleDecide: (decision: ApprovalDecision) => void;
    handleAcceptPlan: () => void | Promise<void>;
    handleRejectPlan: () => void | Promise<void>;
  },
) {
  switch (item.kind) {
    case "async_question":
      return <AsyncQuestionRecord item={item} />;
    case "assistant_message":
      return (
        <AssistantMessage
          item={item}
          commentary={handlers.commentary}
          workspaceId={handlers.workspaceId}
          cwd={handlers.cwd}
          referenceCwd={handlers.referenceCwd}
          referencePaths={handlers.referencePaths}
        />
      );
    case "reasoning":
      return <ReasoningBlock item={item} />;
    case "tool_call": {
      // Approvals stay core-owned: a call waiting on Allow/Deny (or whose
      // decision is in flight or failed) always gets the core card, whose
      // footer is the only approval UI for it.
      const approvalOpen = !!handlers.approval && handlers.approval.resolution?.state !== "resolved";
      const pluginRenderer = approvalOpen ? undefined : findPluginToolRenderer(item.tool_name);
      if (pluginRenderer) {
        return (
          <ContribBoundary id={pluginRenderer.id} variant="block">
            <ContribRender render={pluginRenderer.render} props={{ call: item }} />
          </ContribBoundary>
        );
      }
      const pluginCard = pluginCardFromToolItem(item);
      return isTaskSummaryTool(item) ? (
        <TaskSummaryCard item={item} workspaceId={handlers.workspaceId} />
      ) : isInlineHtmlRender(item) ? (
        <HtmlRenderFrame item={item} />
      ) : pluginCard ? (
        <PluginConversationCard card={pluginCard} workspaceId={handlers.workspaceId ?? null} />
      ) : (
        <ToolCallCard
          item={item}
          turnLive={handlers.turnLive}
          approval={handlers.approval}
          onDecide={handlers.handleDecide}
        />
      );
    }
    case "permission_request":
      switch (item.request_kind) {
        case "plan":
          return (
            <PlanProposalBlock
              item={item}
              onAccept={handlers.handleAcceptPlan}
              onReject={handlers.handleRejectPlan}
            />
          );
        case "user-input": {
          // The interactive picker for user-input prompts lives above the
          // composer (ComposerPendingInputPanel); the transcript keeps a
          // one-line pointer while it's still open.
          if (item.resolution.state === "pending") {
            return (
              <AskResolvedLine outcome="needs-you" className="text-muted-foreground">
                Input requested — answer above the composer.
              </AskResolvedLine>
            );
          }
          if (item.resolution.state === "responding") {
            return <AskResolvedLine outcome="pending">Submitting answers…</AskResolvedLine>;
          }
          if (item.resolution.state === "failed") {
            return <AskResolvedLine outcome="info">{item.resolution.message}</AskResolvedLine>;
          }
          // Resolved: echo the user's selection as a reply bubble so the
          // transcript actually shows that they answered.
          return <UserInputAnswer item={item} />;
        }
        default:
          return (
            <div className="space-y-1">
              {handlers.subagentName && (
                <Eyebrow>
                  From subagent {handlers.subagentName}
                </Eyebrow>
              )}
              <PermissionRequestBlock item={item} onDecide={handlers.handleDecide} />
            </div>
          );
      }
    case "usage_limit":
      // The record only; the countdown and Resume live in the composer strip.
      return (
        <div
          data-testid="usage-limit-record"
          className="flex min-h-6 items-center gap-2.5 text-body-sm text-muted-foreground"
        >
          <Hourglass
            className="size-3.5 shrink-0"
            aria-hidden
          />
          <span className="min-w-0 select-text truncate tabular-nums">
            {usageLimitRecordText(item.resetsAtMs, item.window)}
          </span>
        </div>
      );
    case "turn_ended":
      if (item.status.kind !== "error" || item.usageLimited || item.contextRecovered) return null;
      if (item.status.subtype === "context_exhausted" || item.status.subtype === "context_handoff_failed") {
        return <ContextHandoffFailure threadId={handlers.threadKey} turnId={item.turn_id} />;
      }
      return (
        <div className="flex min-w-0 items-start gap-2.5 py-0.5 text-body-sm text-muted-foreground">
          <X className="mt-0.75 size-3.5 shrink-0 text-bad" aria-hidden />
          <span className="min-w-0 select-text break-words">
            Turn ended: {item.status.subtype}
            {item.status.message ? ` — ${item.status.message}` : ""}
          </span>
        </div>
      );
    case "runtime_notice":
      if (item.signIn) {
        return (
          <SignInNotice
            provider={item.signIn}
            message={item.message}
            workspaceId={handlers.workspaceId ?? null}
          />
        );
      }
      // Compact inline notice — a left-bordered line in the assistant
      // gutter. Amber for advisories the run may recover from (provider
      // rate-limit rejection, enumerated assistant error); red for
      // terminal failures (the session died and this is the cause).
      // Tokens only (design-system no-hardcoded-color). Info is a quiet
      // routine fact (an idle chat was compacted), not an advisory.
      if (item.severity === "info") {
        return (
          <div className="select-text py-0.5 text-label text-subtle-foreground">
            {item.message}
          </div>
        );
      }
      return (
        <div
          data-severity={item.severity}
          className="flex min-w-0 items-start gap-2.5 py-0.5 text-body-sm text-foreground"
        >
          {item.severity === "error" ? (
            <X className="mt-0.75 size-3.5 shrink-0 text-bad" aria-label="Error" />
          ) : (
            <TriangleAlert className="mt-0.75 size-3.5 shrink-0 text-muted-foreground" aria-label="Warning" />
          )}
          <span className="min-w-0 select-text break-words">{item.message}</span>
        </div>
      );
    case "subagent_run":
    case "workflow_run":
      // Rendered full-width above (before the AssistantGutter wrap); this
      // arm only keeps the switch exhaustive.
      return null;
  }
}

function ActivityRow({
  items,
  working,
  turnLive,
  workspaceId,
  onKeepOpen,
}: {
  items: WorkEntry[];
  working: boolean;
  turnLive: boolean;
  workspaceId?: string | null;
  onKeepOpen?: (entryId: string, keep: boolean) => void;
}) {
  return (
    <ActivityBlock
      items={items}
      working={working}
      turnLive={turnLive}
      workspaceId={workspaceId}
      onKeepOpen={onKeepOpen}
    />
  );
}

function TurnFoldRow({
  turnId,
  pinnedBy,
  label,
  expanded,
  failedCount,
  hiddenCount,
  changes,
  liveSince,
  workspaceId,
  cwd,
  onShowTurnDiff,
  onToggleTurnFold,
}: {
  turnId: string;
  pinnedBy: readonly string[];
  label: string;
  expanded: boolean;
  failedCount: number;
  hiddenCount: number;
  changes?: TurnChangeSummary;
  liveSince?: number | null;
  workspaceId?: string | null;
  cwd?: string | null;
  onShowTurnDiff?: (turnId: string, trigger: HTMLElement) => void;
  onToggleTurnFold: (turnId: string, pinnedBy: readonly string[]) => void;
}) {
  const changesChip = changes ? (
    <TurnChangesChip
      changes={changes}
      workspaceId={workspaceId}
      cwd={cwd}
      onShowDiff={
        onShowTurnDiff ? (trigger) => onShowTurnDiff(turnId, trigger) : undefined
      }
    />
  ) : null;
  if (liveSince !== undefined || hiddenCount === 0) {
    // Nothing to fold: the running turn's ticking header (the thread's one
    // clock), or a settled turn whose answer is all it has. Plain text in
    // the fold's place rather than a toggle.
    return (
      <div className="flex min-h-6 flex-wrap items-center gap-x-4 gap-y-1">
        <span className="-ml-0.5 flex items-center gap-2 text-body-sm tabular-nums text-subtle-foreground">
          {/* Holds the chevron's place so every turn's label starts in one column. */}
          <span aria-hidden className="size-3 shrink-0" />
          {liveSince == null ? (
            label
          ) : (
            <TickingText
              compute={(now) => `${label} for ${formatWorkedDuration(now - liveSince)}`}
            />
          )}
        </span>
        {changesChip}
      </div>
    );
  }
  return (
    <div className="flex min-h-6 flex-wrap items-center gap-x-4 gap-y-1">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => onToggleTurnFold(turnId, pinnedBy)}
        className="-ml-0.5 flex items-center gap-2 rounded-sm text-body-sm tabular-nums text-muted-foreground transition-colors duration-100 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
      >
        <ChevronRight
          className={cn("size-3 text-subtle-foreground transition-transform duration-150 ease-drawer", expanded && "rotate-90")}
          aria-hidden
        />
        <span>{label}</span>
        {failedCount > 0 ? (
          <span className="text-bad tabular-nums">
            · {failedCount} failed
          </span>
        ) : null}
      </button>
      {changesChip}
    </div>
  );
}

/** Rows that mount this soon after a turn fold opens are the ones it just
 *  revealed, and fade in rather than appearing in one frame. Opacity only:
 *  the virtualized list measures them at full height straight away, so the
 *  scroll position never moves. Rows realized later by scrolling arrive
 *  without the fade. Module-level because rows are recycled by the list. */
const FOLD_REVEAL_WINDOW_MS = 250;
let foldRevealUntil = 0;

// Two-level memoization (issue #129). Level 1 is `SlotRowMemo`, the whole-row
// wrapper below owns the activity/item branch. `reuseTranscriptSlots` keeps an untouched slot's object
// identity across store rebuilds, so with the reducer's stable `item` /
// `approval` references the wrapper's props
// stay shallow-equal and its default `memo` comparison skips the row entirely —
// including the virtualized row re-render. Level 2 is these leaves
// (`ItemRowMemo` / `ActivityRowMemo`), which independently skip when their own
// props are unchanged. A single streaming token mutates exactly one slot → its
// wrapper AND its leaf are the only things that re-render. (Activity rows
// rebuild their `items` array each pass, like the old tool groups did; the
// stable slot key keeps the scroller row from remounting.)
const ItemRowMemo = memo(ItemRow);
const ActivityRowMemo = memo(ActivityRow);

/**
 * Whole-row wrapper (level-1 memo — see the comment above the leaf memos). It
 * dispatches to the activity/item leaf. Splitting it out is what lets the
 * reused-slot identity skip an
 * untouched row's wrapper re-render, not just its leaf.
 */
function SlotRow({
  slot,
  approval,
  subagentName,
  workspaceId,
  threadKey,
  cwd,
  onShowTurnDiff,
  referenceCwd,
  referencePaths,
  onRespondToRequest,
  onAcceptPlan,
  onRejectPlan,
  onCancelQueued,
  onSendQueuedNow,
  onSteerQueued,
  turnCheckpointByNonce,
  onRevertTurn,
  revertingTurnIndex,
  onToggleTurnFold,
  onKeepWorkLogOpen,
  pluginToolRenderers,
}: {
  /** Snapshot of `transcript.toolRenderer`; a new value re-renders rows so
   *  turning a renderer plugin on or off updates mounted tool cards. */
  pluginToolRenderers?: readonly unknown[];
  slot: TranscriptSlot;
  approval: PermissionRequestItem | null;
  subagentName: string | null;
  workspaceId?: string | null;
  threadKey?: string | null;
  cwd?: string | null;
  /** Opens a turn's git diff; absent when there is no thread to ask. */
  onShowTurnDiff?: (turnId: string, trigger: HTMLElement) => void;
  referenceCwd?: string | null;
  referencePaths?: readonly string[];
  onRespondToRequest: (requestId: string, decision: ApprovalDecision) => void;
  onAcceptPlan: (requestId: string) => void | Promise<void>;
  onRejectPlan: (requestId: string) => void | Promise<void>;
  onCancelQueued?: (queuedId: string, text: string) => void;
  onSendQueuedNow?: (queuedId: string) => void;
  onSteerQueued?: (queuedId: string) => void;
  turnCheckpointByNonce?: ReadonlyMap<string, AgentChatTurnCheckpointRecord>;
  onRevertTurn?: (turnIndex: number) => void;
  revertingTurnIndex?: number | null;
  onToggleTurnFold: (turnId: string, pinnedBy: readonly string[]) => void;
  onKeepWorkLogOpen?: (entryId: string, keep: boolean) => void;
}) {
  // About 28px between turns (a message's action strip below it adds the
  // rest), 14px between the pieces of one answer.
  const marginClass =
    slot.body.kind === "activity"
      ? "mt-3"
      : slot.body.kind === "turn_fold"
        ? "mt-3"
        : slot.body.kind === "delegation" || slot.body.kind === "suggested_tasks"
          ? "mt-3.5"
          : slot.body.item.kind === "user_message"
            ? "mt-4"
            : slot.turnStart
              ? "mt-3"
              : "mt-3.5";
  const [revealed] = useState(() => performance.now() < foldRevealUntil);
  return (
    <div
      data-message-id={slot.messageId}
      className={cn(
        marginClass,
        revealed && "animate-in fade-in-0 duration-150 ease-drawer",
      )}
    >
      {slot.body.kind === "activity" ? (
        <ActivityRowMemo
          items={slot.body.items}
          working={slot.body.working}
          turnLive={slot.body.turnLive}
          workspaceId={workspaceId}
          onKeepOpen={onKeepWorkLogOpen}
        />
      ) : slot.body.kind === "turn_fold" ? (
        <TurnFoldRow
          turnId={slot.body.turnId}
          pinnedBy={slot.body.pinnedBy}
          label={slot.body.label}
          expanded={slot.body.expanded}
          failedCount={slot.body.failedCount}
          hiddenCount={slot.body.hiddenCount}
          changes={slot.body.changes}
          liveSince={slot.body.liveSince}
          workspaceId={workspaceId}
          cwd={cwd}
          onShowTurnDiff={onShowTurnDiff}
          onToggleTurnFold={onToggleTurnFold}
        />
      ) : slot.body.kind === "delegation" ? (
        // Memoized itself; `entries` keeps identity across untouched rebuilds.
        <DelegationCard entries={slot.body.entries} />
      ) : slot.body.kind === "suggested_tasks" ? (
        <SuggestedTasksCard call={slot.body.call} views={slot.body.views} />
      ) : (
        <ItemRowMemo
          item={slot.body.item}
          commentary={slot.body.commentary}
          turnLive={slot.body.turnLive}
          approval={approval}
          subagentName={subagentName}
          onRespondToRequest={onRespondToRequest}
          onAcceptPlan={onAcceptPlan}
          onRejectPlan={onRejectPlan}
          onCancelQueued={onCancelQueued}
          onSendQueuedNow={onSendQueuedNow}
          onSteerQueued={onSteerQueued}
          turnCheckpointByNonce={turnCheckpointByNonce}
          onRevertTurn={onRevertTurn}
          revertingTurnIndex={revertingTurnIndex}
          workspaceId={workspaceId}
          threadKey={threadKey}
          cwd={cwd}
          referenceCwd={referenceCwd}
          referencePaths={referencePaths}
          pluginToolRenderers={pluginToolRenderers}
        />
      )}
    </div>
  );
}

const SlotRowMemo = memo(SlotRow);
