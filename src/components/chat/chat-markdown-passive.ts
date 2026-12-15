import { createContext, useContext } from "react";

export const ChatMarkdownPassiveContext = createContext(false);
export function useChatMarkdownPassive() {
  return useContext(ChatMarkdownPassiveContext);
}
