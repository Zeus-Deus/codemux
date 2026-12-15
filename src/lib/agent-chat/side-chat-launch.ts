import { toast } from "@/lib/toast";
import { useUIStore } from "@/stores/ui-store";
import type { AgentChatProviderKind } from "@/tauri/types";

import {
  parseBtwCommand,
  sideChatSupported,
  sideChatUnavailableMessage,
  startSideChat,
} from "./side-chat";

export function askSideQuestion(args: {
  text: string;
  threadId: string | null;
  provider: AgentChatProviderKind | null | undefined;
  workspaceId: string | null | undefined;
}): "started" | "refused" | null {
  const command = parseBtwCommand(args.text);
  if (!command) return null;
  if (!command.question) {
    toast.error("Add a question after /btw", {
      description: "For example: /btw what does the retry loop do?",
    });
    return "refused";
  }
  if (!sideChatSupported(args.provider)) {
    toast.info(sideChatUnavailableMessage(args.provider));
    return "refused";
  }
  if (!args.threadId || !args.workspaceId) {
    toast.info("Start the chat first", {
      description: "Side questions fork the chat's session, so send a message before asking one.",
    });
    return "refused";
  }
  void startSideChat({
    threadId: args.threadId,
    workspaceId: args.workspaceId,
    provider: args.provider!,
    question: command.question,
  });
  useUIStore.getState().setRightPanelTab(args.workspaceId, "side-chat");
  return "started";
}

export function withBtwPrefix(draft: string): string {
  if (/^\s*\/btw(\s|$)/i.test(draft)) return draft;
  return `/btw ${draft.replace(/^\s+/, "")}`;
}
