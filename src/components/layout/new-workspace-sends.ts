import {
  useChatDraftStore,
  type ChatDraft,
  type ChatDraftStore,
  type DraftId,
} from "@/stores/chat-draft-store";

const startedAt = new Map<DraftId, number>();

useChatDraftStore.subscribe((state, prev) => {
  for (const draft of Object.values(state.draftsById)) {
    if (!draft.promoting) continue;
    if (prev.draftsById[draft.draftId]?.promoting) continue;
    startedAt.set(draft.draftId, Date.now());
  }
  for (const id of startedAt.keys()) {
    if (!(id in state.draftsById)) startedAt.delete(id);
  }
});

export function promotionStartedAt(draftId: DraftId): number | undefined {
  return startedAt.get(draftId);
}

export function selectNewWorkspaceDraftsInFlight(
  s: ChatDraftStore,
): ChatDraft[] {
  const out: ChatDraft[] = [];
  for (const draft of Object.values(s.draftsById)) {
    if (draft.target.kind === "existing_workspace") continue;
    if (!startedAt.has(draft.draftId)) continue;
    if (draft.promoting || draft.promotedTo !== null) out.push(draft);
  }
  return out;
}
