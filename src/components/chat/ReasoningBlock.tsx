import { Lightbulb } from "lucide-react";
import { memo } from "react";

import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace";
import type { ReasoningItem } from "@/lib/agent-chat/types";

export const ReasoningBlock = memo(function ReasoningBlock({
  item,
}: {
  item: ReasoningItem;
}) {
  return (
    <div className="-mx-1 select-text px-1 py-0.5">
      <Trace>
        <TraceCollapsible>
          <TraceCollapsibleTrigger>
            <TraceLine status={item.streaming ? "running" : undefined}>
              <TraceIcon>
                <Lightbulb />
              </TraceIcon>
              <TraceTitle>{deriveLabel(item)}</TraceTitle>
            </TraceLine>
          </TraceCollapsibleTrigger>
          {item.text.length > 0 && (
            <TraceCollapsibleContent className="ml-0 border-l-0 pl-6">
              <p className="whitespace-pre-wrap break-words text-body italic leading-[1.6] text-muted-foreground">
                {item.text}
              </p>
            </TraceCollapsibleContent>
          )}
        </TraceCollapsible>
      </Trace>
    </div>
  );
});

function deriveLabel(item: ReasoningItem): string {
  if (item.streaming) return "Thinking…";
  if (item.duration_ms != null) {
    const seconds = Math.max(1, Math.round(item.duration_ms / 1000));
    return `Thought for ${seconds}s`;
  }
  return "Thought";
}
