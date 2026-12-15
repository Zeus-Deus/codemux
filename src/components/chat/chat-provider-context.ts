import { createContext, useContext } from "react";

import type { AgentChatProviderKind } from "@/tauri/types";

export const ChatProviderContext = createContext<AgentChatProviderKind | null>(null);
export function useChatProvider() {
  return useContext(ChatProviderContext);
}
