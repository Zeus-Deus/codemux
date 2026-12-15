import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useDraftComposerFocusStore } from "@/stores/draft-composer-focus-store";

export function startNewHomeAgent(): void {
  const store = useChatDraftStore.getState();
  const draft = store.getOrCreateHomeDraft({ lockedToHome: true });
  store.setActiveDraft(draft.draftId);
  useDraftComposerFocusStore.getState().requestFocus(draft.draftId);
}
