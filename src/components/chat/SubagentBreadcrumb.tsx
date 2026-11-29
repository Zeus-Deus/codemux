import { ChevronLeft, ChevronRight } from "lucide-react";

import {
  statusTone,
  subagentStatusLabel,
} from "@/lib/agent-chat/subagents";
import type { SubagentView, SubagentViewStatus } from "@/lib/agent-chat/types";
import { StatusIndicator, type StatusKind } from "@/components/ui/status-indicator";

const SUBAGENT_STATUS: Record<SubagentViewStatus, StatusKind> = {
  pending: "idle",
  running: "working",
  completed: "done",
  failed: "failed",
  stopped: "idle",
  interrupted: "failed",
};
import { cn } from "@/lib/utils";
import { PanelHeader } from "@/components/ui/panel-header";

/**
 * Breadcrumb sub-header shown while a subagent drill-in is open (design
 * "Enter a subagent to watch it work"). Replaces the orchestrator
 * sub-header: a back affordance to the orchestrator, the subagent's
 * ordinal glyph + name, the model in mono, and a right-aligned
 * status symbol and word. Esc / the back button return to the orchestrator
 * (handled by the pane).
 */
export function SubagentBreadcrumb({
  subagent,
  ordinal,
  onBack,
}: {
  subagent: SubagentView;
  ordinal: number;
  onBack: () => void;
}) {
  const tone = statusTone(subagent.status);
  const name = subagent.name ?? subagent.agentType ?? "Subagent";
  const label = subagentStatusLabel(subagent);

  return (
    <PanelHeader
      data-testid="subagent-breadcrumb"
      className={cn(
        "gap-2.5 bg-background px-3",
        // Under the floating titlebar (a lone chat tab), start below its
        // 40px band. Otherwise the band's tabs and actions cover this row.
        "[[data-under-titlebar=true]_&]:mt-10",
      )}
    >
      <button
        type="button"
        onClick={onBack}
        className="flex h-6.5 shrink-0 items-center gap-1.5 rounded-control px-2 text-body-sm font-medium text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground"
      >
        <ChevronLeft className="size-3.5" aria-hidden />
        Orchestrator
      </button>
      <ChevronRight
        className="size-3 shrink-0 text-subtle-foreground"
        aria-hidden
      />
      <span className="flex min-w-0 items-center gap-2 text-body font-semibold text-foreground">
        <span
          className={cn(
            "flex h-[19px] w-[19px] shrink-0 items-center justify-center rounded-md font-mono text-caption",
            tone.chipBg,
          )}
        >
          {ordinal || "•"}
        </span>
        <span className="truncate">{name}</span>
      </span>
      {subagent.model && (
        <span className="shrink-0 font-mono text-label text-muted-foreground">
          {subagent.model}
        </span>
      )}
      <StatusIndicator
        showLabel
        status={SUBAGENT_STATUS[subagent.status]}
        label={label}
        className="ml-auto shrink-0 text-label"
      />
    </PanelHeader>
  );
}
