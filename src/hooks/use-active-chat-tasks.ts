import { useMemo } from "react";

import { useAgentChatStore } from "@/stores/agent-chat-store";
import type { TasksSnapshot } from "@/tauri/events";
import type { AgentChatProviderKind, WorkspaceSnapshot } from "@/tauri/types";
import { findPane } from "@/lib/pane-navigation";

export function useActiveChatTasks(workspace: WorkspaceSnapshot | null): {
  threadId: string | null;
  provider: AgentChatProviderKind | null;
  tasks: TasksSnapshot | null;
  updatedAt?: number | null;
  streaming?: boolean;
} {
  const chat = useMemo(() => {
    if (!workspace) return null;
    const surface = workspace.surfaces.find(
      (candidate) => candidate.surface_id === workspace.active_surface_id,
    );
    if (!surface) return null;
    const pane = findPane(surface.root, surface.active_pane_id);
    return pane?.kind === "agent_chat" ? pane : null;
  }, [workspace]);
  const threadId = chat?.thread_id ?? null;

  const tasks = useAgentChatStore((state) =>
    threadId ? (state.threads[threadId]?.tasks ?? null) : null,
  );
  const updatedAt = useAgentChatStore((state) =>
    threadId ? (state.threads[threadId]?.tasksUpdatedAt ?? null) : null,
  );
  const streaming = useAgentChatStore((state) =>
    threadId ? (state.threads[threadId]?.streaming ?? false) : false,
  );
  return { threadId, provider: chat?.provider ?? null, tasks, updatedAt, streaming };
}
