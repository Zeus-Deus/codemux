import { useCustomAcp } from "@/stores/custom-acp-store";
import { useEffect, useRef } from "react";

import {
  clearAgentChatAttach,
  registerAgentChatAttach,
} from "@/lib/agent-chat/attach-registry";
import { releaseRemoteChannel } from "@/remote/channel";
import { useRemoteReconnectEpoch } from "@/remote/remote-connection-store";
import {
  attachAgentChatOutput,
  Channel,
  detachAgentChatOutput,
} from "@/tauri/commands";
import type { AgentChatEventPayload } from "@/tauri/events";

export function useAgentChatEvents(
  threadId: string | null,
  handler: (payload: AgentChatEventPayload) => void,
) {
  const handlerRef = useRef(handler);
  const reconnectEpoch = useRemoteReconnectEpoch();
  useEffect(() => {
    handlerRef.current = handler;
  }, [handler]);

  useEffect(() => {
    if (threadId == null) return;
    let cancelled = false;
    const channel = new Channel<AgentChatEventPayload>((payload) => {
      if (cancelled) return;
      if (payload.thread_id !== threadId) return;
      if (payload.event.type === "session_state_changed" && payload.event.thread_id === threadId && useCustomAcp.getState().bindings[threadId]) {
        const live = payload.event.status.status !== "closed" && payload.event.status.status !== "error";
        useCustomAcp.getState().markLive(threadId, live);
      }
      handlerRef.current(payload);
    });
    const attached = attachAgentChatOutput(threadId, channel);
    registerAgentChatAttach(threadId, attached);
    attached.catch((error) => {
      if (!cancelled) releaseRemoteChannel(channel.id);
      console.error("[agent-chat] attach_agent_chat_output failed:", error);
    });
    return () => {
      cancelled = true;
      releaseRemoteChannel(channel.id);
      clearAgentChatAttach(threadId, attached);
      // Serialize detach behind the attach so out-of-order delivery
      // can't detach before the attach registers. The generation
      // token makes a late detach a no-op if a newer pane already
      // re-attached this thread.
      void attached
        .then((generation) => detachAgentChatOutput(threadId, generation))
        .catch(() => {});
    };
  }, [threadId, reconnectEpoch]);
}
