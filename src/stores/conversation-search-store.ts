import { create } from "zustand";

export interface PendingChatInput {
  id: string;
  kind: "approval" | "callback_question" | "question";
}

export interface ConversationSearchTarget {
  threadId: string;
  messageId: number | null;
  turnId: string | null;
  pendingInput?: PendingChatInput;
  nonce: number;
}

interface ConversationSearchState {
  target: ConversationSearchTarget | null;
  navigateTo: (
    target: Omit<ConversationSearchTarget, "nonce">,
  ) => ConversationSearchTarget;
  clearHandled: (nonce: number) => void;
}

let nextNavigationNonce = 0;

export const useConversationSearchStore = create<ConversationSearchState>(
  (set) => ({
    target: null,
    navigateTo: (target) => {
      const next = { ...target, nonce: ++nextNavigationNonce };
      set({ target: next });
      return next;
    },
    clearHandled: (nonce) =>
      set((state) =>
        state.target?.nonce === nonce ? { target: null } : state,
      ),
  }),
);
