import { invoke } from "@tauri-apps/api/core";
import type { AgentChatProviderKind } from "./types";

export interface SideChatTurn {
  question: string;
  answer: string;
  status: "streaming" | "done" | "error";
  error?: string;
}

export interface SavedSideChat {
  side_id: string;
  provider: AgentChatProviderKind;
  model: string | null;
  effort: string | null;
  turns: SideChatTurn[];
}

export interface SideChatStarted {
  model: string | null;
  effort: string | null;
}

export const listSideChats = (threadId: string) =>
  invoke<SavedSideChat[]>("agent_chat_side_chat_list", { threadId });
export const startSideChatSession = (sideId: string, threadId: string, text: string) =>
  invoke<SideChatStarted | null | undefined>("agent_chat_side_chat_start", { sideId, threadId, text });
export const sendSideChatMessage = (sideId: string, text: string) =>
  invoke<void>("agent_chat_side_chat_send", { sideId, text });
export const closeSideChatSession = (sideId: string) =>
  invoke<void>("agent_chat_side_chat_close", { sideId });
