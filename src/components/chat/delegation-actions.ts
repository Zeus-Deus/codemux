import { beginRemoteNavigation, isCurrentRemoteNavigation } from "@/remote/navigation";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";
import { toast } from "@/lib/toast";
import { agentChatInterruptTurn, agentChatOpenSearchResult } from "@/tauri/commands";
import { useConversationSearchStore, type PendingChatInput } from "@/stores/conversation-search-store";
import type { AgentChatProviderKind } from "@/tauri/types";

/**
 * The two things a user can do to a delegated task from the parent chat.
 * Both reuse existing commands: a child is an ordinary chat, so Open is the
 * search-result opener (focuses its tab, or reopens it from history) and
 * Stop is that chat's own interrupt, which the backend also reads as
 * "stop this delegated task quietly".
 */

/** Focus the child chat's tab and optionally reveal its pending input. */
export async function openDelegatedChat(
  childThreadId: string,
  pendingInput?: PendingChatInput,
): Promise<void> {
  const navigation = useConversationSearchStore.getState();
  const target = pendingInput && navigation.navigateTo({
    threadId: childThreadId,
    messageId: null,
    turnId: null,
    pendingInput,
  });
  try {
    const remote = isRemoteClient();
    const sequence = beginRemoteNavigation();
    const opened = await (remote ? agentChatOpenSearchResult(childThreadId, sequence) : agentChatOpenSearchResult(childThreadId));
    if (remote && isCurrentRemoteNavigation(sequence)) await activateWorkspaceInteraction(opened.workspace_id);
  } catch (error) {
    if (target) navigation.clearHandled(target.nonce);
    toast.error("Couldn't open the delegated chat", {
      description: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Stop one delegated task. Errors are expected and ignored: a child that is
 * idle, or still starting, has no turn to interrupt ("no active turn"), yet
 * the backend has already marked the task Stopped before it tried.
 */
export async function stopDelegatedTask(
  provider: AgentChatProviderKind,
  childThreadId: string,
): Promise<void> {
  try {
    await agentChatInterruptTurn(provider, childThreadId);
  } catch (error) {
    console.warn("[delegation] stop reported an error", error);
  }
}
