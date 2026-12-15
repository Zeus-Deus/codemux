import { create } from "zustand";
import type { QuestionAttention } from "@/tauri/tasks";

export type { QuestionAttention } from "@/tauri/tasks";

export const useQuestionAttention = create<QuestionAttention>(() => ({
  revision: -1,
  workspaces: {},
}));
export function setQuestionAttention(snapshot: QuestionAttention) {
  if (snapshot.revision >= useQuestionAttention.getState().revision)
    useQuestionAttention.setState(snapshot);
}
