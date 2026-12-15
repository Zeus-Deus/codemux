import type {
  ChatViewItem,
  PermissionRequestItem,
} from "@/lib/agent-chat/types";

import type { TranscriptSlot } from "./transcript-slots";

export function lookupApproval(
  item: ChatViewItem,
  requestsById: Map<string, PermissionRequestItem>,
): PermissionRequestItem | null {
  if (item.kind === "tool_call" && item.approval_request_id != null) {
    return requestsById.get(item.approval_request_id) ?? null;
  }
  if (item.kind === "workflow_run" && item.approvalRequestId != null) {
    return requestsById.get(item.approvalRequestId) ?? null;
  }
  return null;
}

export function deriveAlwaysRenderKeys(
  slots: readonly TranscriptSlot[],
  requestsById: Map<string, PermissionRequestItem>,
): string[] {
  const keys: string[] = [];
  for (const slot of slots) {
    if (slot.body.kind !== "item") continue;
    const item = slot.body.item;
    if (item.kind === "user_message" && item.queued) {
      keys.push(slot.key);
      continue;
    }
    if (
      item.kind === "permission_request" &&
      (item.resolution.state === "pending" ||
        item.resolution.state === "responding")
    ) {
      keys.push(slot.key);
      continue;
    }
    const approval = lookupApproval(item, requestsById);
    if (
      approval &&
      (approval.resolution.state === "pending" ||
        approval.resolution.state === "responding")
    ) {
      keys.push(slot.key);
    }
  }
  return keys;
}
