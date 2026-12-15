import { Bot, ChevronRight, Lightbulb, Minimize2, PenLine, type LucideIcon } from "lucide-react";
import { useMemo } from "react";

import { Trace, TraceIcon, TraceLine, TraceTitle } from "@/components/ui/trace";
import { countRunningSubagents } from "@/lib/agent-chat/subagents";
import type { ChatViewItem } from "@/lib/agent-chat/types";
import { cn } from "@/lib/utils";
import { useUIStore } from "@/stores/ui-store";

import { toolIcon } from "./tool-visuals";

export function StreamingMarker({
  messages,
  workspaceId,
  compacting = false,
}: {
  messages: ChatViewItem[];
  workspaceId?: string | null;
  compacting?: boolean;
}) {
  const { label, waiting, icon: Icon } = useMemo(
    () =>
      compacting
        ? { label: "Summarizing context…", waiting: 0, icon: Minimize2 }
        : deriveStreamingStatus(messages),
    [compacting, messages],
  );

  const line = (
    <TraceLine status="running">
      <TraceIcon>
        <Icon />
      </TraceIcon>
      <TraceTitle>{label}</TraceTitle>
    </TraceLine>
  );

  return (
    <div
      className="py-0.5"
      role="status"
      aria-label={compacting ? "Agent is summarizing context" : "Agent is working"}
    >
      <Trace>
        {waiting > 0 && workspaceId ? (
          <WaitingLine waiting={waiting} workspaceId={workspaceId}>
            {line}
          </WaitingLine>
        ) : (
          <div>{line}</div>
        )}
      </Trace>
    </div>
  );
}

function WaitingLine({
  waiting,
  workspaceId,
  children,
}: {
  waiting: number;
  workspaceId: string;
  children: React.ReactNode;
}) {
  const selected = useUIStore(
    (state) => state.rightPanelTabs[workspaceId] === "subagents",
  );
  const setRightPanelTab = useUIStore((state) => state.setRightPanelTab);
  return (
    <button
      type="button"
      onClick={() => setRightPanelTab(workspaceId, "subagents")}
      aria-pressed={selected}
      aria-label={`View ${waiting} background task${waiting === 1 ? "" : "s"}`}
      className={cn("group/waiting flex items-center gap-1.5", selected && "text-foreground")}
    >
      {children}
      <span className="flex shrink-0 items-center gap-0.5 text-caption font-medium text-subtle-foreground transition-colors duration-150 group-hover/waiting:text-foreground">
        View
        <ChevronRight
          className="size-3 transition-transform duration-150 group-hover/waiting:translate-x-0.5"
          aria-hidden
        />
      </span>
    </button>
  );
}

export function deriveStreamingStatus(messages: ChatViewItem[]): {
  label: string;
  waiting: number;
  icon: LucideIcon;
} {
  const thinking = { label: "Thinking…", waiting: 0, icon: Lightbulb };
  const last = messages[messages.length - 1];
  if (!last) return thinking;
  switch (last.kind) {
    case "tool_call":
      if (last.status === "running") {
        return { label: `Running ${last.tool_name}…`, waiting: 0, icon: toolIcon(last.tool_name) };
      }
      break;
    case "assistant_message":
      if (last.streaming) return { label: "Writing…", waiting: 0, icon: PenLine };
      break;
    default:
      break;
  }
  const waiting = countRunningSubagents(messages, true);
  if (waiting === 1) return { label: "Waiting on a background task…", waiting, icon: Bot };
  if (waiting > 1) {
    return { label: `Waiting on ${waiting} background tasks…`, waiting, icon: Bot };
  }
  return thinking;
}
