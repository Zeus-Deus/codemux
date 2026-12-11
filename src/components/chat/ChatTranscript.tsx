import { useDurableTasks } from "@/lib/agent-chat/durable-tasks";
import { DurableTasksContext } from "./durable-task-context";
import { memo, useContext, useEffect, useMemo, useRef } from "react";
import { isInteractionTraceEnabled, markPaneReady } from "@/lib/perf/interaction-trace";
import { observeTranscriptReady } from "@/lib/perf/transcript-ready";

import { shouldShowThinkingIndicator } from "@/lib/agent-chat/thinking";
import type { ChatViewItem } from "@/lib/agent-chat/types";
import type { ApprovalDecision } from "@/tauri/events";
import type { AgentChatProviderKind } from "@/tauri/types";
import type { AgentChatTurnCheckpointRecord } from "@/tauri/commands";

import { LazyBoundary } from "@/components/ui/lazy-boundary";
import { useProviderRuntimeIntent } from "@/stores/provider-runtime-intent-store";
import { TranscriptCacheMount } from "./transcript-cache";
import { TranscriptBindingContext } from "./transcript-cache-binding";
import { MessageList } from "./MessageList";
import { AsyncQuestionThreadContext } from "./AsyncQuestionPanel";
import { ChatMarkdownPassiveContext } from "./chat-markdown-passive";
import { RemoteTaskContext, type RemoteTaskScope } from "./remote-task-context";
import { ChatProviderContext } from "./chat-provider-context";
import { ChatForkContext } from "./ChatFork";
import { PluginTranscriptThreadContext } from "@/components/plugins/PluginConversationCard";
import type { SendAnchorRequest } from "./send-scroll-state";

interface Props {
  messages: ChatViewItem[];
  compacting?: boolean;
  /** True while a turn is in flight — either the backend has
   *  acknowledged streaming OR the composer's optimistic flag is set.
   *  Drives the transcript-tail "working" marker. */
  streaming: boolean;
  /** Stall-watchdog state — drives the amber "no activity" tail notice. */
  stalled?: { silentForSecs: number } | null;
  /** Stops the running turn from the stall notice. Must be stable. */
  onStop?: () => void;
  /** True when the last run never cleanly settled — drives the
   *  "Run interrupted" tail divider. */
  interrupted?: boolean;
  /** The new-turn scroll contract's navigation intent (`{ clientNonce,
   *  nonce }`). Forwarded verbatim to MessageList, which owns the scroll
   *  intent; this layer only has to not break the memo boundary, so the
   *  object identity must stay stable between sends. */
  sendAnchor?: SendAnchorRequest | null;
  /** Pane-owned "which send nonce is already positioned" record — forwarded
   *  so a MessageList remount under a still-live anchor re-reserves the
   *  response space without re-running the positioning scroll. */
  positionedNonceRef?: { current: number | null };
  /** Thread identity — forwarded so the list resets to `following-end` when
   *  the pane switches threads. */
  threadKey?: string | null;
  /** Virtual-list jump request from the docked subagent activity bar. */
  subagentJumpRequest?: { cardId: string; subagentId?: string; nonce: number } | null;
  /** One-shot deep link from global conversation search. */
  conversationSearchJumpRequest?: {
    messageId: number | null;
    turnId: string | null;
    nonce: number;
  } | null;
  onConversationSearchJumpHandled?: (nonce: number) => void;
  /** Scroll to one transcript row by item id (the goal row's Jump). */
  messageJumpRequest?: {
    itemId: string;
    turnId?: string | null;
    nonce: number;
  } | null;
  /** Optional session-created timestamp for the top session-start marker
   *  (design D2). Forwarded to MessageList; Stage 3 wires the real value. */
  sessionStartedAt?: number;
  /** The session's chat provider. Forwarded to MessageList to brand the
   *  assistant-turn avatar with the provider's official mark. */
  provider?: AgentChatProviderKind | null;
  /** Explicit pane permission for portal intent capture; unknown provenance is denied. */
  runtimeIntentAllowed?: boolean;
  /** Text-only snapshots must not automatically load linked resources. */
  passive?: boolean;
  /** Live pane authority published inside both cached and uncached transcripts. */
  remoteTaskScope?: RemoteTaskScope | null;
  onRespondToRequest: (requestId: string, decision: ApprovalDecision) => void;
  onAcceptPlan: (requestId: string) => void | Promise<void>;
  onRejectPlan: (requestId: string) => void | Promise<void>;
  /** Follow-up queueing: cancel a queued turn (X on the greyed bubble).
   *  `text` is passed back so the caller can restore it to the composer. */
  onCancelQueued?: (queuedId: string, text: string) => void;
  /** Follow-up queueing: send a queued turn now (steer) — soft-interrupts
   *  the active turn and dispatches this message immediately. */
  onSendQueuedNow?: (queuedId: string) => void;
  onSteerQueued?: (queuedId: string) => void;
  /** Committed checkpoint keyed by the user bubble's client nonce. */
  turnCheckpointByNonce?: ReadonlyMap<string, AgentChatTurnCheckpointRecord>;
  onRevertTurn?: (turnIndex: number) => void;
  revertingTurnIndex?: number | null;
  /** Enter a subagent's read-only drill-in (design "Enter subagent"). */
  onEnterSubagent?: (subagentId: string, inMain?: boolean) => void;
  /** Forwarded to MessageList for the WorkflowRunCard "Open panel"
   *  affordance and the GUI-mode background-browser chip lookup. */
  workspaceId?: string | null;
  /** Active worktree root for resolving relative source references. */
  cwd?: string | null;
  /** Forwarded to `MessageList`: transitions of "reader has left the live
   *  edge", which updates the overlay's reading-back state. Must be stable. */
  onReadingBackChange?: (readingBack: boolean) => void;
}

/**
 * Transcript shell. The scroll container and stick-to-bottom tracking
 * (owned by the shadcn scroller engine inside `MessageList`) both live
 * inside `MessageList` — this layer just sizes it and derives the
 * thinking-pulse flag.
 *
 * Memoized: this is the boundary that keeps composer keystrokes out of the
 * timeline. `AgentChatPane` re-renders on every character (it owns the
 * draft), but none of the props below move while the user types, so the
 * whole transcript subtree skips.
 */
export const ChatTranscript = memo(function ChatTranscript({
  messages,
  compacting = false,
  streaming,
  stalled,
  onStop,
  interrupted,
  sendAnchor,
  positionedNonceRef,
  threadKey,
  subagentJumpRequest,
  conversationSearchJumpRequest,
  onConversationSearchJumpHandled,
  messageJumpRequest,
  sessionStartedAt,
  provider,
  runtimeIntentAllowed = false,
  passive = false,
  remoteTaskScope = null,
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
  const binding = useContext(TranscriptBindingContext);
  const chatFork = useContext(ChatForkContext);
  const cacheKey = binding && binding.workspaceId === workspaceId && binding.threadKey === threadKey &&
    binding.provider === provider && binding.cwd === cwd ? binding.key : null;
  const rootRef = useRef<HTMLDivElement>(null);
  const hasMessages = messages.length > 0;
  useEffect(() => {
    if (!isInteractionTraceEnabled() || !workspaceId || !hasMessages || !rootRef.current) return;
    return observeTranscriptReady(rootRef.current, () => {
      markPaneReady("agent-chat", { target: workspaceId });
    });
  }, [workspaceId, threadKey, hasMessages]);

  const showThinking = useMemo(
    () => shouldShowThinkingIndicator(messages, streaming),
    [messages, streaming],
  );

  const durableTasks = useDurableTasks(threadKey);
  const list = (
    <DurableTasksContext.Provider value={durableTasks}>
    <ChatMarkdownPassiveContext.Provider value={passive}>
      <RemoteTaskContext.Provider value={remoteTaskScope}>
      <AsyncQuestionThreadContext.Provider value={passive ? null : (threadKey ?? null)}>
      <ChatProviderContext.Provider value={provider ?? null}>
      <ChatForkContext.Provider value={chatFork}>
      <PluginTranscriptThreadContext.Provider value={threadKey ?? null}>
      <MessageList
        messages={messages}
        showThinking={showThinking}
        streaming={streaming}
        compacting={compacting}
        stalled={stalled}
        onStop={onStop}
        interrupted={interrupted}
        sendAnchor={sendAnchor}
        positionedNonceRef={positionedNonceRef}
        threadKey={threadKey}
        subagentJumpRequest={subagentJumpRequest}
        conversationSearchJumpRequest={conversationSearchJumpRequest}
        onConversationSearchJumpHandled={onConversationSearchJumpHandled}
        messageJumpRequest={messageJumpRequest}
        sessionStartedAt={sessionStartedAt}
        provider={provider}
        onRespondToRequest={onRespondToRequest}
        onAcceptPlan={onAcceptPlan}
        onRejectPlan={onRejectPlan}
        onCancelQueued={onCancelQueued}
        onSendQueuedNow={onSendQueuedNow}
          onSteerQueued={onSteerQueued}
        turnCheckpointByNonce={turnCheckpointByNonce}
        onRevertTurn={onRevertTurn}
        revertingTurnIndex={revertingTurnIndex}
        onEnterSubagent={onEnterSubagent}
        workspaceId={workspaceId}
        cwd={cwd}
        onReadingBackChange={onReadingBackChange}
      />
      </PluginTranscriptThreadContext.Provider>
      </ChatForkContext.Provider>
      </ChatProviderContext.Provider>
      </AsyncQuestionThreadContext.Provider>
      </RemoteTaskContext.Provider>
    </ChatMarkdownPassiveContext.Provider>
    </DurableTasksContext.Provider>
  );
  // Portals follow React ancestry, not the physical slot's ancestry. The
  // sole pane is already active; reproduce only AgentChatPane's runtime-intent
  // capture here. The uncached path still bubbles through the normal pane.
  const observeIntent = () => { if (runtimeIntentAllowed && provider) useProviderRuntimeIntent.getState().observe(provider); };
  return (
    <div ref={rootRef} className="flex-1 min-h-0 w-full">
      {cacheKey ? <TranscriptCacheMount cacheKey={cacheKey}>
        <div className="h-full min-h-0 w-full" onFocusCapture={observeIntent}
          onKeyDownCapture={observeIntent} onPointerDownCapture={observeIntent}>
          <LazyBoundary label="agent chat" className="h-full">{list}</LazyBoundary>
        </div>
      </TranscriptCacheMount> : list}
    </div>
  );
});
