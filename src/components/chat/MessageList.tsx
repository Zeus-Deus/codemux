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
  streaming?: boolean;
  stalled?: { silentForSecs: number } | null;
  onStop?: () => void;
  interrupted?: boolean;
  sendAnchor?: SendAnchorRequest | null;
  positionedNonceRef?: { current: number | null };
  threadKey?: string | null;
  subagentJumpRequest?: { cardId: string; subagentId?: string; nonce: number } | null;
  conversationSearchJumpRequest?: (ConversationSearchJumpTarget & { nonce: number }) | null;
  onConversationSearchJumpHandled?: (nonce: number) => void;
  messageJumpRequest?: {
    itemId: string;
    turnId?: string | null;
    nonce: number;
  } | null;
  sessionStartedAt?: number;
  provider?: AgentChatProviderKind | null;
  onRespondToRequest: (requestId: string, decision: ApprovalDecision) => void;
  onAcceptPlan: (requestId: string) => void | Promise<void>;
  onRejectPlan: (requestId: string) => void | Promise<void>;
  onCancelQueued?: (queuedId: string, text: string) => void;
  onSendQueuedNow?: (queuedId: string) => void;
  onSteerQueued?: (queuedId: string) => void;
  turnCheckpointByNonce?: ReadonlyMap<string, AgentChatTurnCheckpointRecord>;
  onRevertTurn?: (turnIndex: number) => void;
  revertingTurnIndex?: number | null;
  onEnterSubagent?: OpenSubagent;
  workspaceId?: string | null;
  cwd?: string | null;
  onReadingBackChange?: (readingBack: boolean) => void;
}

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

  const fadeEnabled = useSyncExternalStore(
    subscribeTranscriptFade,
    transcriptFadeEnabled,
    transcriptFadeEnabled,
  );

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

  const [expandedTurnIds, setExpandedTurnIds] = useState<Set<string>>(
    () => new Set(),
  );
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
  const keepWorkLogOpen = useCallback((entryId: string, keep: boolean) => {
    setExpandedTurnIds((current) => {
      if (current.has(entryId) === keep) return current;
      const next = new Set(current);
      if (keep) next.add(entryId);
      else next.delete(entryId);
      return next;
    });
  }, []);

  const prevSlotsRef = useRef<TranscriptSlot[] | undefined>(undefined);
  const { slots, alwaysRenderKeys } = useMemo(() => {
    const next = getTranscriptPresentation(
      history,
      streaming && !compacting,
      expandedTurnIds,
      prevSlotsRef.current,
    );
    prevSlotsRef.current = next.slots;
    return next;
  }, [expandedTurnIds, history, streaming, compacting]);

  const tailBody = [...slots].reverse().find(slot => !(slot.body.kind === 'item' && isAppReceipt(slot.body.item)))?.body ?? null;
  const tailIsWorkingActivity =
    tailBody?.kind === "activity" && tailBody.working;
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

  const modeRef = useRef<SendScrollMode>("following-end");
  const isAtEndRef = useRef(true);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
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
  const pillEpochRef = useRef(0);
  const userScrollGenerationRef = useRef(0);
  const followGenerationRef = useRef<number | null>(0);
  const anchorIndexRef = useRef<number | null>(null);
  const anchorReadyRef = useRef<{ nonce: number; info: SendAnchorReadyInfo } | null>(null);
  const localPositionedNonceRef = useRef<number | null>(null);
  const positionedRef = positionedNonceRef ?? localPositionedNonceRef;
  const settledNonceRef = useRef<number | null>(null);
  const glideOwnerNonceRef = useRef<number | null>(null);
  const pendingPositionNonceRef = useRef<number | null>(null);
  const settleCleanupRef = useRef<(() => void) | null>(null);
  const anchorFrameRef = useRef<number | null>(null);
  const driftFrameRef = useRef<number | null>(null);
  const spacerCollapsedNonceRef = useRef<number | null>(null);
  const [endPinRestoredNonce, setEndPinRestoredNonce] = useState<number | null>(
    null,
  );

  const ownsScroll = useCallback(
    () => followGenerationRef.current === userScrollGenerationRef.current,
    [],
  );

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
  useEffect(() => () => tailGlide.cancel(), [tailGlide, threadKey]);

  const disclosureHoldRef = useRef<(() => void) | null>(null);
  const claimEpochRef = useRef(0);
  const [disclosureHold, setDisclosureHold] = useState(false);
  useEffect(() => () => disclosureHoldRef.current?.(), [threadKey]);

  const claimScroll = useCallback((mode: SendScrollMode) => {
    claimEpochRef.current += 1;
    modeRef.current = mode;
    isAtEndRef.current = true;
    followGenerationRef.current = userScrollGenerationRef.current;
    anchorIndexRef.current = null;
    spacerCollapsedNonceRef.current = null;
    pillEpochRef.current += 1;
  }, []);

  const sendNonceRef = useRef<number | null>(null);
  const glideInFlight = useCallback(() => {
    const nonce = sendNonceRef.current;
    return (
      nonce !== null &&
      positionedRef.current === nonce &&
      settledNonceRef.current !== nonce
    );
  }, [positionedRef]);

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

  const scheduleJumpToLatest = useCallback(() => {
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

  const cancelFollowForUserNavigation = useCallback(() => {
    tailGlide.cancel();
    disclosureHoldRef.current?.();
    userScrollGenerationRef.current += 1;
    followGenerationRef.current = null;
    modeRef.current = "free-scrolling";
    anchorIndexRef.current = null;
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

  const anchorClientNonce = sendAnchor?.clientNonce ?? null;
  const sendNonce = sendAnchor?.nonce ?? null;
  sendNonceRef.current = sendNonce;
  const lastSendNonceRef = useRef<number | null>(null);
  const lastThreadKeyRef = useRef<string | null | undefined>(threadKey);
  if (lastThreadKeyRef.current !== threadKey) {
    lastThreadKeyRef.current = threadKey;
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
      claimScroll("following-end");
      setShowJumpToLatest(false);
    } else {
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
      pendingPositionNonceRef.current = null;
      settleCleanupRef.current?.();
      if (glideOwnerNonceRef.current !== null) {
        settledNonceRef.current = glideOwnerNonceRef.current;
        glideOwnerNonceRef.current = null;
      }
    },
    [],
  );

  const handleIsAtEndChange = useCallback(
    (atEnd: boolean) => {
      const changed = isAtEndRef.current !== atEnd;
      isAtEndRef.current = atEnd;
      if (!atEnd && ownsScroll()) {
        hideJumpToLatest();
        return;
      }
      if (atEnd && ownsScroll() && glideInFlight()) {
        hideJumpToLatest();
        return;
      }
      if (!changed) return;
      if (atEnd) {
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

  useEffect(() => {
    const state = listRef.current?.getState();
    if (!state) return;
    const atEnd = state.isNearEnd ?? state.isAtEnd;
    handleIsAtEndChange(atEnd);
    if (!atEnd && !ownsScroll()) scheduleJumpToLatest();
    return state.listen("isNearEnd", handleIsAtEndChange);
  }, [handleIsAtEndChange, ownsScroll, scheduleJumpToLatest]);

  useEffect(() => {
    let removeListeners: (() => void) | null = null;
    const frame = requestAnimationFrame(() => {
      const viewport = listRef.current?.getScrollableNode();
      if (!viewport) return;
      const onGesture = () => cancelFollowForUserNavigation();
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
      anchorIndexRef.current = anchorIndex;

      if (positionedRef.current === nonce) {
        if (glideOwnerNonceRef.current !== nonce) {
          settledNonceRef.current = nonce;
          maybeRestoreEndPin(nonce);
        }
        return;
      }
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
            if (attemptsLeft > 0) position(attemptsLeft - 1);
            else pendingPositionNonceRef.current = null;
            return;
          }
          pendingPositionNonceRef.current = null;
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
            const settle = (viaTimeout: boolean) => {
              if (finished) return;
              finished = true;
              window.clearTimeout(fallback);
              viewport?.removeEventListener("scrollend", onScrollEnd);
              settleCleanupRef.current = null;
              settledNonceRef.current = nonce;
              maybeRestoreEndPin(nonce);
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
            const onScrollEnd = () => {
              if (finished) return;
              if (!landedOnAnchorTarget(
                  listRef.current,
                  anchorIndexRef.current ?? targetIndex,
                  SEND_ANCHOR_OFFSET + topInsetRef.current,
                )) {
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

  useEffect(() => {
    const ready = anchorReadyRef.current;
    if (ready && ready.nonce === sendNonce) handleAnchorReady(ready.info);
  }, [handleAnchorReady, sendNonce]);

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

  const handleAnchorSizeChanged = useCallback(
    (size?: number) => {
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
      if (driftFrameRef.current !== null) {
        cancelAnimationFrame(driftFrameRef.current);
      }
      driftFrameRef.current = requestAnimationFrame(() => {
        driftFrameRef.current = null;
        if (ownsScroll()) return;
        const current = listRef.current;
        if (!current) return;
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

  const endPinReleased =
    endPinRestoredNonce !== null && endPinRestoredNonce === sendNonce;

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

  const [initialScrollAtEnd] = useState(
    () => anchoredEndSpace?.anchorIndex !== 0 || positionedRef.current === sendNonce,
  );

  const glideReplacesPinRef = useRef(false);
  glideReplacesPinRef.current =
    glideFollow && !(anchoredEndSpace && !endPinReleased);

  const followEnd = (list: LegendListRef) => {
    const node = list.getScrollableNode();
    const gap = node ? node.scrollHeight - node.clientHeight - node.scrollTop : 0;
    if (!glideFollowRef.current || !node || gap > node.clientHeight) {
      tailGlide.cancel();
      void list.scrollToEnd({ animated: false });
      return;
    }
    const epoch = claimEpochRef.current;
    tailGlide.follow(() => {
      if (!ownsScroll() || claimEpochRef.current !== epoch) return null;
      if (modeRef.current === "free-scrolling") return null;
      const current = listRef.current?.getScrollableNode();
      return current ? current.scrollHeight - current.clientHeight : null;
    });
  };

  advanceRef.current = () => {
    if (!ownsScroll()) return;
    if (disclosureHoldRef.current) return;
    const list = listRef.current;
    if (!list) return;
    const state = list.getState();
    if (glideInFlight()) return;
    if (modeRef.current === "anchoring-turn") {
      if (endPinReleased && glideFollowRef.current) {
        if (!state.isAtEnd) followEnd(list);
        return;
      }
      const anchorIndex = anchorIndexRef.current;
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
    if (!anchoredEndSpace || endPinReleased) {
      if (!state.isAtEnd) followEnd(list);
      return;
    }
    if (!realContentOverflowsViewport(state, sendAnchorOffset)) return;
    followEnd(list);
  };

  useEffect(() => {
    if (!ownsScroll()) return;
    scheduleAdvance();
  }, [anchoredEndSpace, ownsScroll, scheduleAdvance, slots, threadKey]);

  useEffect(() => {
    const state = listRef.current?.getState();
    if (!state) return;
    return state.listen("isNearEnd", (atEnd) => {
      if (atEnd || !ownsScroll() || modeRef.current !== "following-end") return;
      scheduleAdvance();
    });
  }, [ownsScroll, scheduleAdvance, threadKey]);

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

  const handleJumpToLatest = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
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

  useEffect(() => {
    listRef.current?.getScrollableNode()?.setAttribute("data-transcript-viewport", "");
  }, []);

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cancelFollowForUserNavigation, messageJumpRequest]);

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

  const listHeader = useMemo(
    () => (
      <div className={CHAT_COLUMN} style={{ paddingTop: 26 + topInset }}>
        <SessionStartMarker startedAt={sessionStartedAt} />
      </div>
    ),
    [sessionStartedAt, topInset],
  );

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
        extraData={renderItem}
        estimatedItemSize={112}
        estimatedHeaderSize={48}
        drawDistance={1000}
        recycleItems={false}
        alwaysRender={
          alwaysRenderKeys.length > 0 ? { keys: alwaysRenderKeys } : undefined
        }
        initialScrollAtEnd={initialScrollAtEnd}
        anchoredEndSpace={anchoredEndSpace}
        maintainScrollAtEnd={
          (anchoredEndSpace && !endPinReleased) || glideFollow || disclosureHold
            ? false
            : MAINTAIN_SCROLL_AT_END
        }
        maintainScrollAtEndThreshold={0.03}
        maintainVisibleContentPosition={MAINTAIN_VISIBLE_CONTENT_POSITION}
        aria-busy={showThinking || undefined}
        data-slot="transcript-list"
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
          inert={!showJumpToLatest}
          aria-hidden={showJumpToLatest ? undefined : true}
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget && !showJumpToLatest) {
              setJumpPillMounted(false);
            }
          }}
          variant="secondary"
          size="sm"
          style={{
            bottom: "calc(1rem + var(--composer-overlay-height, 0px))",
          }}
          className={cn(
            "absolute left-1/2 z-10 w-auto -translate-x-1/2 rounded-full bg-popover font-semibold shadow-float ease-out hover:bg-popover hover:text-foreground data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:slide-in-from-bottom-2 data-[state=open]:duration-150 data-[state=closed]:pointer-events-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-bottom-1 data-[state=closed]:duration-100",
            approvalPending ? "text-needs-you" : "text-muted-foreground",
          )}
        >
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

const JUMP_PILL_SHOW_DELAY_MS = 150;

const STALL_THRESHOLD_SECS = 600;

const SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

const SPACE_ACTIVATED_CONTROLS =
  "button, summary, [role='button'], [role='checkbox'], [role='switch'], [role='tab'], [role='menuitem'], [role='option'], [role='radio']";

const ANCHOR_POSITION_ATTEMPTS = 12;

const SEND_ANCHOR_SETTLE_FALLBACK_MS = 750;

const SEND_ANCHOR_SETTLE_TOLERANCE_PX = 4;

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

function prefersReducedMotion(): boolean {
  if (document.documentElement.classList.contains("reduce-motion")) return true;
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

const DISCLOSURE_SETTLE_MS = 400;

const DISCLOSURE_REVEAL_PX = 96;

const TAIL_GLIDE_LINGER_MS = 600;

const MAINTAIN_VISIBLE_CONTENT_POSITION = { data: true, size: true } as const;

const MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: {
    dataChange: true,
    footerLayout: true,
    itemLayout: true,
    layout: true,
  },
} as const;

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

function subagentNameFor(
  item: ChatViewItem,
  subagentNames: Map<string, string>,
): string | null {
  if (item.kind !== "permission_request" || !item.subagent_id) return null;
  return subagentNames.get(item.subagent_id) ?? "subagent";
}

function transcriptSlotKey(slot: TranscriptSlot): string {
  return slot.key;
}

function transcriptSlotsAreEqual(
  previous: TranscriptSlot,
  item: TranscriptSlot,
): boolean {
  return previous === item;
}

function transcriptSlotType(slot: TranscriptSlot): string {
  if (slot.body.kind === "activity") return "activity";
  if (slot.body.kind === "turn_fold") return "turn_fold";
  if (slot.body.kind === "delegation") return "delegation";
  if (slot.body.kind === "suggested_tasks") return "suggested_tasks";
  return slot.body.item.kind;
}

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
  pluginToolRenderers?: readonly unknown[];
  item: ChatViewItem;
  commentary?: boolean;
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

  if (item.kind === "user_message" && !item.queued && isAutoResumeText(item.text)) {
    return (
      <AutoResumedTurnDivider
        text={item.text}
        label="Resumed automatically after usage limit reset"
      />
    );
  }
  if (item.kind === "user_message" && !item.queued && isRestartResumeText(item.text)) {
    return <AutoResumedTurnDivider text={item.text} label="Resumed after restart" />;
  }

  if (item.kind === "user_message" && !item.queued && !item.notification && isDelegationResultsMessage(item)) {
    return <LegacyDelegationResult text={item.text} />;
  }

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

  if (item.kind === "subagent_run") {
    return null;
  }

  if (item.kind === "remote_task") {
    return <RemoteTaskRow task={item.task} />;
  }

  if (item.kind === "chat_workflow") {
    return <ChatWorkflowCard runId={item.runId} workspaceId={item.workspaceId} threadId={item.threadId} />;
  }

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
    return (
      <div className="flex min-h-6 flex-wrap items-center gap-x-4 gap-y-1">
        <span className="-ml-0.5 flex items-center gap-2 text-body-sm tabular-nums text-subtle-foreground">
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

const FOLD_REVEAL_WINDOW_MS = 250;
let foldRevealUntil = 0;

const ItemRowMemo = memo(ItemRow);
const ActivityRowMemo = memo(ActivityRow);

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
  pluginToolRenderers?: readonly unknown[];
  slot: TranscriptSlot;
  approval: PermissionRequestItem | null;
  subagentName: string | null;
  workspaceId?: string | null;
  threadKey?: string | null;
  cwd?: string | null;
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
