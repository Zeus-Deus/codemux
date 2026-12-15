import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { getQuestionAttention } from "@/tauri/tasks";
import {
  setQuestionAttention,
  type QuestionAttention,
} from "@/stores/async-question-attention-store";

export function useAsyncQuestionAttention() {
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<QuestionAttention>("agent-chat-question-attention", (e) => {
      if (!disposed) setQuestionAttention(e.payload);
    })
      .then(async (stop) => {
        if (disposed) {
          stop();
          return;
        }
        unlisten = stop;
        const snapshot = await getQuestionAttention();
        if (!disposed && snapshot) setQuestionAttention(snapshot);
      })
      .catch((error) =>
        console.warn(
          "[agent-chat] Could not subscribe to question attention",
          error,
        ),
      );
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
}
