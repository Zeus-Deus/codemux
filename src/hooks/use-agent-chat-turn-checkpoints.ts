import { useEffect, useRef, useState } from "react";

import { useTauriEvent } from "@/hooks/use-tauri-event";
import {
  agentChatListTurnCheckpoints,
  type AgentChatTurnCheckpointRecord,
} from "@/tauri/commands";
import {
  onAgentChatTurnCheckpoint,
  onAgentChatTurnCheckpointReverted,
  onAgentChatTurnCheckpointsInvalidated,
  type AgentChatTurnCheckpointPayload,
  type AgentChatTurnCheckpointRevertedPayload,
} from "@/tauri/events";

function applyCheckpoint(
  current: AgentChatTurnCheckpointRecord[],
  payload: AgentChatTurnCheckpointPayload,
): AgentChatTurnCheckpointRecord[] {
  const withoutSame = current.filter(
    (record) =>
      record.turn_index >= payload.oldest_turn_index &&
      record.turn_index !== payload.checkpoint.turn_index,
  );
  return [...withoutSame, payload.checkpoint].sort(
    (a, b) => a.turn_index - b.turn_index,
  );
}

export function useAgentChatTurnCheckpoints(
  threadId: string | null,
): AgentChatTurnCheckpointRecord[] {
  const [checkpoints, setCheckpoints] = useState<
    AgentChatTurnCheckpointRecord[]
  >([]);
  const pendingAdditions = useRef<AgentChatTurnCheckpointPayload[] | null>(null);

  useTauriEvent<AgentChatTurnCheckpointPayload>(
    onAgentChatTurnCheckpoint,
    (payload) => {
      if (payload.thread_id !== threadId) return;
      pendingAdditions.current?.push(payload);
      setCheckpoints((current) => applyCheckpoint(current, payload));
    },
    [threadId],
  );

  useTauriEvent<AgentChatTurnCheckpointRevertedPayload>(
    onAgentChatTurnCheckpointReverted,
    (payload) => {
      if (payload.thread_id !== threadId) return;
      pendingAdditions.current = null;
      setCheckpoints(payload.remaining_checkpoints);
    },
    [threadId],
  );

  useTauriEvent<string>(
    onAgentChatTurnCheckpointsInvalidated,
    (invalidatedThreadId) => {
      if (invalidatedThreadId !== threadId) return;
      pendingAdditions.current = null;
      setCheckpoints([]);
    },
    [threadId],
  );

  useEffect(() => {
    setCheckpoints((current) => (current.length === 0 ? current : []));
    pendingAdditions.current = null;
    if (threadId == null) return;
    pendingAdditions.current = [];
    let cancelled = false;
    void agentChatListTurnCheckpoints(threadId)
      .then((records) => {
        if (cancelled) return;
        const additions = pendingAdditions.current;
        pendingAdditions.current = null;
        if (additions !== null) {
          setCheckpoints(additions.reduce(applyCheckpoint, records));
        }
      })
      .catch((error) => {
        if (cancelled) return;
        pendingAdditions.current = null;
        console.warn("[agent-chat] turn checkpoint fetch failed:", error);
      });
    return () => {
      cancelled = true;
      pendingAdditions.current = null;
    };
  }, [threadId]);

  return checkpoints;
}
