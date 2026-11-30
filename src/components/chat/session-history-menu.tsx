import { Check, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { groupSessionsByDate, sessionDisplayTitle } from "@/lib/agent-chat/session-history";
import { cn } from "@/lib/utils";
import {
  agentChatDeleteSession,
  agentChatListSessions,
  type AgentChatSessionRecord,
} from "@/tauri/commands";
import { eyebrowVariants } from "@/components/ui/eyebrow";

const LIST_LIMIT = 50;

export interface UseSessionHistoryArgs {
  /** Whether the surrounding menu is open — the fetch only fires while
   *  open so a closed dropdown never hits the backend. */
  open: boolean;
  workspaceId: string;
  cwd: string | null;
  /** Test seam — render the given sessions synchronously and skip the
   *  `agent_chat_list_sessions` invoke. */
  sessionsOverride?: AgentChatSessionRecord[];
  /** Test seam — skip the delete invoke. */
  onDeleteOverride?: (threadId: string) => void;
}

export interface UseSessionHistory {
  sessions: AgentChatSessionRecord[];
  loading: boolean;
  /** Optimistically drop a row and fire the delete (or the override). */
  handleDelete: (threadId: string) => void;
}

/**
 * Fetch + delete state for the session-history dropdown. Shared by the
 * legacy per-pane {@link SessionSelector} and the GUI-chrome title-bar
 * chat tab so both drive the same list off one implementation.
 */
export function useSessionHistory({
  open,
  workspaceId,
  cwd,
  sessionsOverride,
  onDeleteOverride,
}: UseSessionHistoryArgs): UseSessionHistory {
  const [sessions, setSessions] = useState<AgentChatSessionRecord[]>(
    sessionsOverride ?? [],
  );
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (sessionsOverride) {
      setSessions(sessionsOverride);
      return;
    }
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    agentChatListSessions(workspaceId, cwd, LIST_LIMIT)
      .then((rows) => {
        if (!cancelled) setSessions(rows);
      })
      .catch((err) => {
        console.warn("[agent-chat] failed to list sessions", err);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, workspaceId, cwd, sessionsOverride]);

  const handleDelete = (threadId: string) => {
    setSessions((prev) => prev.filter((s) => s.thread_id !== threadId));
    if (onDeleteOverride) {
      onDeleteOverride(threadId);
      return;
    }
    agentChatDeleteSession(threadId).catch((err) => {
      console.warn("[agent-chat] failed to delete session", err);
    });
  };

  return { sessions, loading, handleDelete };
}

export interface SessionHistoryListProps {
  sessions: AgentChatSessionRecord[];
  loading: boolean;
  activeThreadId: string | null;
  onSelect: (record: AgentChatSessionRecord) => void;
  onNewChat: () => void;
  onDelete: (threadId: string) => void;
  /** Close the surrounding menu after an action. */
  closeMenu: () => void;
  /** Optional item (e.g. "Restore checkpoint") rendered at the top of the
   *  menu, just below the New chat row and above the history separator.
   *  Provide a full `DropdownMenuItem` node. */
  footerItem?: React.ReactNode;
}

/**
 * The New chat row + grouped session list. Renders INSIDE a
 * `DropdownMenuContent`, so both consumers wrap it in their own
 * `DropdownMenu`. One source of truth for the list markup + row
 * behavior (delete-on-hover, current indicator, resume-on-click).
 */
export function SessionHistoryList({
  sessions,
  loading,
  activeThreadId,
  onSelect,
  onNewChat,
  onDelete,
  closeMenu,
  footerItem,
}: SessionHistoryListProps) {
  const buckets = useMemo(() => groupSessionsByDate(sessions), [sessions]);

  return (
    <>
      <DropdownMenuItem
        onSelect={() => {
          onNewChat();
          closeMenu();
        }}
        data-testid="session-selector-new-chat"
      >
        <Plus className="size-3.5" />
        New chat
      </DropdownMenuItem>
      {footerItem}
      <DropdownMenuSeparator />
      {loading && sessions.length === 0 && (
        <div className="px-2 py-4 text-center text-label text-muted-foreground">
          Loading…
        </div>
      )}
      {!loading && sessions.length === 0 && (
        <div className="px-2 py-4 text-center text-label text-muted-foreground">
          No previous chats
        </div>
      )}
      {buckets.map((bucket) => (
        <div key={bucket.key}>
          <DropdownMenuLabel className={eyebrowVariants({ tone: "muted" })}>
            {bucket.label}
          </DropdownMenuLabel>
          {bucket.sessions.map((session) => (
            <SessionRow
              key={session.thread_id}
              session={session}
              isActive={session.thread_id === activeThreadId}
              onSelect={() => {
                if (session.thread_id === activeThreadId) {
                  closeMenu();
                  return;
                }
                onSelect(session);
                closeMenu();
              }}
              onDelete={() => onDelete(session.thread_id)}
            />
          ))}
        </div>
      ))}
    </>
  );
}

interface SessionRowProps {
  session: AgentChatSessionRecord;
  isActive: boolean;
  onSelect: () => void;
  onDelete: () => void;
}

function SessionRow({ session, isActive, onSelect, onDelete }: SessionRowProps) {
  return (
    <DropdownMenuItem
      onSelect={(e) => {
        // Prevent the trash-icon path from bubbling into a row select.
        if ((e.target as HTMLElement)?.closest("[data-session-delete]")) {
          e.preventDefault();
          return;
        }
        onSelect();
      }}
      className={cn(
        "group/row flex items-center justify-between gap-2 pr-1",
        isActive && "font-medium text-foreground",
      )}
      // The check marks the session this chat is showing; the radio role
      // exposes that as the menu's checked row.
      role="menuitemradio"
      aria-checked={isActive}
      data-testid={`session-row-${session.thread_id}`}
    >
      <span className="flex-1 truncate text-label">
        {sessionDisplayTitle(session)}
      </span>
      <button
        type="button"
        aria-label="Delete chat"
        data-session-delete
        data-testid={`session-delete-${session.thread_id}`}
        className="rounded-sm p-1 opacity-0 transition-opacity duration-150 hover:bg-bad-soft hover:text-bad group-hover/row:opacity-100"
        onClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          onDelete();
        }}
      >
        <Trash2 className="size-3" />
      </button>
      <span className="size-4 shrink-0" aria-hidden>
        {isActive && <Check className="size-4" />}
      </span>
    </DropdownMenuItem>
  );
}
