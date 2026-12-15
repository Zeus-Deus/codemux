import { isDelegationResultsMessage } from "@/lib/agent-chat/message-provenance";

import type { TranscriptSlot } from "./transcript-slots";

export interface TrailEntry {
  messageId: string;
  slotIndex: number;
  turnIndex: number;
  userText: string;
  replySnippet: string;
}

export function buildTrailEntries(slots: TranscriptSlot[]): TrailEntry[] {
  const entries: TrailEntry[] = [];
  let turnIndex = 0;
  for (let i = 0; i < slots.length; i++) {
    const body = slots[i].body;
    if (
      body.kind !== "item" ||
      body.item.kind !== "user_message" ||
      body.item.inflight
    )
      continue;

    let replySnippet = "";
    for (let j = i + 1; j < slots.length; j++) {
      const next = slots[j].body;
      if (next.kind !== "item") continue;
      if (next.item.kind === "user_message" && !next.item.inflight) break;
      if (next.item.kind === "assistant_message") {
        replySnippet = next.item.text.trim();
        break;
      }
    }

    entries.push({
      messageId: slots[i].messageId,
      slotIndex: i,
      turnIndex,
      userText: isDelegationResultsMessage(body.item)
        ? "Delegated results"
        : body.item.text.trim(),
      replySnippet,
    });
    turnIndex += 1;
  }
  return entries;
}

export function sampleTrailIndices(count: number, maxTicks: number): number[] {
  if (count <= 0) return [];
  if (count <= maxTicks) {
    return Array.from({ length: count }, (_, i) => i);
  }
  const out: number[] = [];
  for (let k = 0; k < maxTicks; k++) {
    const idx = Math.round((k * (count - 1)) / (maxTicks - 1));
    if (out.length === 0 || idx !== out[out.length - 1]) out.push(idx);
  }
  return out;
}

export function findTrailEntryAtOffset(
  entries: TrailEntry[],
  offset: number,
  positionAtIndex: (slotIndex: number) => number,
): number {
  let low = 0;
  let high = entries.length - 1;
  let active = -1;

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const rowTop = positionAtIndex(entries[middle].slotIndex);
    if (Number.isFinite(rowTop) && rowTop <= offset) {
      active = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  return active;
}
