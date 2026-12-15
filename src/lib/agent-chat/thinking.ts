import { isDelegatedRow } from "./delegation";
import { isAppReceipt, type ChatViewItem, type ChatWorkflowItem, type RemoteTaskItem } from "./types";

export function shouldShowThinkingIndicator(
  messages: ChatViewItem[],
  streaming: boolean,
): boolean {
  if (!streaming) return false;
  let last: Exclude<ChatViewItem, RemoteTaskItem | ChatWorkflowItem> | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const item = messages[index];
    if (!isAppReceipt(item)) { last = item; break; }
  }
  if (!last) return true;
  switch (last.kind) {
    case "assistant_message":
      if (last.streaming && last.text.length === 0) return true;
      return !last.streaming;
    case "reasoning":
      return !last.streaming;
    case "tool_call":
      return last.status !== "running";
    case "permission_request":
      return last.resolution.state !== "pending";
    case "subagent_run":
      return last.subagents.every(
        (s) =>
          isDelegatedRow(s) || (s.status !== "running" && s.status !== "pending"),
      );
    case "workflow_run":
      return last.status !== "running" && last.status !== "pending_approval";
    case "async_question":
    case "user_message":
    case "turn_ended":
    case "runtime_notice":
    case "context_handoff":
    case "provider_switch":
      return true;
    case "usage_limit":
      return false;
  }
}
