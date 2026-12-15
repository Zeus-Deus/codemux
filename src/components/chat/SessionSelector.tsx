import { ChevronDown } from "lucide-react";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  SessionHistoryList,
  useSessionHistory,
} from "@/components/chat/session-history-menu";
import { sessionDisplayTitle } from "@/lib/agent-chat/session-history";
import {
  type AgentChatSessionRecord,
} from "@/tauri/commands";

export interface SessionSelectorProps {
  workspaceId: string;
  cwd: string | null;
  activeThreadId: string | null;
  onSelect: (record: AgentChatSessionRecord) => void;
  onNewChat: () => void;
  /**
   * Test seam — when provided, skip the `agent_chat_list_sessions`
   * invoke and render the given sessions synchronously. Lets unit
   * tests drive the dropdown without stubbing out Tauri.
   */
  sessionsOverride?: AgentChatSessionRecord[];
  onDeleteOverride?: (threadId: string) => void;
  footerItem?: React.ReactNode;
}

export function SessionSelector({
  workspaceId,
  cwd,
  activeThreadId,
  onSelect,
  onNewChat,
  sessionsOverride,
  onDeleteOverride,
  footerItem,
}: SessionSelectorProps) {
  const [open, setOpen] = useState(false);
  const { sessions, loading, handleDelete } = useSessionHistory({
    open,
    workspaceId,
    cwd,
    sessionsOverride,
    onDeleteOverride,
  });

  const active = useMemo(
    () => sessions.find((s) => s.thread_id === activeThreadId) ?? null,
    [sessions, activeThreadId],
  );

  const triggerLabel = active
    ? sessionDisplayTitle(active)
    : activeThreadId
    ? "New chat"
    : "History";

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="xs"
          className="gap-1 font-normal text-muted-foreground hover:text-foreground"
          aria-label="Chat history"
          data-testid="session-selector-trigger"
        >
          <span className="max-w-50 truncate">{triggerLabel}</span>
          <ChevronDown className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="w-80 max-h-100 overflow-y-auto"
        data-testid="session-selector-content"
      >
        <SessionHistoryList
          sessions={sessions}
          loading={loading}
          activeThreadId={activeThreadId}
          onSelect={onSelect}
          onNewChat={onNewChat}
          onDelete={handleDelete}
          closeMenu={() => setOpen(false)}
          footerItem={footerItem}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
