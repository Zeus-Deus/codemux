import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";

import { activeWorkflowRun, latestWorkflowRun } from "@/lib/agent-chat/workflows";
import type { WorkflowRunItem } from "@/lib/agent-chat/types";
import { selectThread, useAgentChatStore } from "@/stores/agent-chat-store";
import type { PaneNodeSnapshot, WorkspaceSnapshot } from "@/tauri/types";

function collectAgentChatThreadIds(node: PaneNodeSnapshot): string[] {
  if (node.kind === "split") return node.children.flatMap(collectAgentChatThreadIds);
  if (node.kind === "agent_chat" && node.thread_id) return [node.thread_id];
  return [];
}

export interface WorkspaceWorkflow {
  run: WorkflowRunItem | null;
  threadId: string | null;
}

export function useWorkspaceWorkflow(
  workspace: WorkspaceSnapshot | null,
): WorkspaceWorkflow {
  const threadIds = useMemo(() => {
    if (!workspace) return [];
    const ids: string[] = [];
    for (const surface of workspace.surfaces) {
      ids.push(...collectAgentChatThreadIds(surface.root));
    }
    return ids;
  }, [workspace]);

  return useAgentChatStore(
    useShallow((state) => {
      let bestRun: WorkflowRunItem | null = null;
      let bestThreadId: string | null = null;
      let fallbackRun: WorkflowRunItem | null = null;
      let fallbackThreadId: string | null = null;

      for (const threadId of threadIds) {
        const slice = selectThread(threadId)(state);
        if (!slice) continue;

        const active = activeWorkflowRun(slice.messages);
        if (active) {
          if (!bestRun || active.startedAt > bestRun.startedAt) {
            bestRun = active;
            bestThreadId = threadId;
          }
          continue;
        }

        const latest = latestWorkflowRun(slice.messages);
        if (latest && (!fallbackRun || latest.startedAt > fallbackRun.startedAt)) {
          fallbackRun = latest;
          fallbackThreadId = threadId;
        }
      }

      if (bestRun) return { run: bestRun, threadId: bestThreadId };
      return { run: fallbackRun, threadId: fallbackThreadId };
    }),
  );
}
