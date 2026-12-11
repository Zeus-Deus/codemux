import { isDelegatedRow } from "./delegation";
import { isAppReceipt, type ChatViewItem, type ChatWorkflowItem, type RemoteTaskItem } from "./types";

/**
 * Decide whether to render the transcript-tail "thinking" pulse.
 *
 * The pulse fills the dead time between a user action and the first
 * visible agent response: after submit, after AskUserQuestion answers,
 * after plan accept/reject. Once the agent emits an observable signal
 * (streaming prose, a running tool, a pending approval) the indicator
 * steps back so it never competes with that signal for attention.
 *
 * Tail-based: the caller passes `messages` in append order (seq is
 * strictly increasing, so array order matches seq order) and we
 * inspect the last item. That's all we need — once a new activity
 * lands, its own affordance takes over.
 */
export function shouldShowThinkingIndicator(
  messages: ChatViewItem[],
  streaming: boolean,
): boolean {
  if (!streaming) return false;
  // App-owned remote receipts have a separate execution clock. They neither
  // create nor suppress the local provider's heartbeat.
  let last: Exclude<ChatViewItem, RemoteTaskItem | ChatWorkflowItem> | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const item = messages[index];
    if (!isAppReceipt(item)) { last = item; break; }
  }
  if (!last) return true;
  switch (last.kind) {
    case "assistant_message":
      // A streaming assistant tail normally renders its own caret, so the
      // pulse steps back (`!streaming` → false). But a streaming-but-EMPTY
      // tail renders nothing yet — keep the marker up so the turn never
      // looks finished. Layer 1 drops empty deltas before they become an
      // item; this is defense in depth for providers that still land one.
      if (last.streaming && last.text.length === 0) return true;
      return !last.streaming;
    case "reasoning":
      // A streaming reasoning block renders its own "Thinking…" header, so
      // the tail pulse steps back; once sealed it's dead time again.
      return !last.streaming;
    case "tool_call":
      return last.status !== "running";
    case "permission_request":
      return last.resolution.state !== "pending";
    case "subagent_run":
      // The orchestration card renders its own live spinners while any
      // subagent is working, so the tail pulse steps back; once every
      // subagent finishes it's dead time again (waiting on the
      // orchestrator to resume). A cross-provider delegation is not the
      // parent's work — its card shows the child, and the parent is still
      // composing its reply.
      return last.subagents.every(
        (s) =>
          isDelegatedRow(s) || (s.status !== "running" && s.status !== "pending"),
      );
    case "workflow_run":
      // The workflow card shows its own spinner/progress bar while the
      // run is live (and the approval card while pending), so the tail
      // pulse steps back until the run reaches a terminal state.
      return last.status !== "running" && last.status !== "pending_approval";
    case "async_question":
    case "user_message":
    case "turn_ended":
    case "runtime_notice":
    case "context_handoff":
    case "provider_switch":
      // Settled inline rows — back to dead time waiting on the agent, so
      // the tail pulse fills the gap (still gated by `streaming` above).
      return true;
    case "usage_limit":
      // The provider stopped the run; its closing turn_completed is all
      // that is left to arrive, so there is nothing to wait on.
      return false;
  }
}
