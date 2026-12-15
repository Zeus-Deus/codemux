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
  streaming: boolean;
  stalled?: { silentForSecs: number } | null;
  onStop?: () => void;
  interrupted?: boolean;
  /** The new-turn scroll contract's navigation intent (`{ clientNonce,
   *  nonce }`). Forwarded verbatim to MessageList, which owns the scroll
   *  intent; this layer only has to not break the memo boundary, so the
   *  object identity must stay stable between sends. */
  sendAnchor?: SendAnchorRequest | null;
  positionedNonceRef?: { current: number | null };
  threadKey?: string | null;
  subagentJumpRequest?: { cardId: string; subagentId?: string; nonce: number } | null;
  conversationSearchJumpRequest?: {
    messageId: number | null;
    turnId: string | null;
    nonce: number;
  } | null;
  onConversationSearchJumpHandled?: (nonce: number) => void;
  messageJumpRequest?: {
    itemId: string;
    turnId?: string | null;
    nonce: number;
  } | null;
  sessionStartedAt?: number;
  provider?: AgentChatProviderKind | null;
  runtimeIntentAllowed?: boolean;
  passive?: boolean;
  remoteTaskScope?: RemoteTaskScope | null;
  onRespondToRequest: (requestId: string, decision: ApprovalDecision) => void;
  onAcceptPlan: (requestId: string) => void | Promise<void>;
  onRejectPlan: (requestId: string) => void | Promise<void>;
  onCancelQueued?: (queuedId: string, text: string) => void;
  onSendQueuedNow?: (queuedId: string) => void;
  onSteerQueued?: (queuedId: string) => void;
  turnCheckpointByNonce?: ReadonlyMap<string, AgentChatTurnCheckpointRecord>;
  onRevertTurn?: (turnIndex: number) => void;
  revertingTurnIndex?: number | null;
  onEnterSubagent?: (subagentId: string, inMain?: boolean) => void;
  workspaceId?: string | null;
  cwd?: string | null;
  onReadingBackChange?: (readingBack: boolean) => void;
}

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
