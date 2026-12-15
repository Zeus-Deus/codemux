import { createContext, useContext } from "react";

export const ChatMarkdownStreamingContext = createContext(false);

export function useChatMarkdownStreaming(): boolean {
  return useContext(ChatMarkdownStreamingContext);
}
