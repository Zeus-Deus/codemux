import { ArrowUpLeft } from "lucide-react";

import { Button } from "@/components/ui/button";
import { StatusIndicator, type StatusKind } from "@/components/ui/status-indicator";
import {
  delegationElapsedLabel,
  isRunning,
  subagentStatusLabel,
  subagentToolCount,
} from "@/lib/agent-chat/subagents";
import type { SubagentView, SubagentViewStatus } from "@/lib/agent-chat/types";
import { cn } from "@/lib/utils";

import { SubagentUsage } from "./SubagentUsage";
import { TickingText } from "./TickingText";

const SUBAGENT_STATUS: Record<SubagentViewStatus, StatusKind> = {
  pending: "idle",
  running: "working",
  completed: "done",
  failed: "failed",
  stopped: "idle",
  interrupted: "idle",
};

export function SubagentBreadcrumb({
  subagent,
  onBack,
  inMain,
}: {
  subagent: SubagentView;
  onBack?: () => void;
  inMain?: boolean;
}) {
  const name = subagent.name ?? subagent.agentType ?? "Subagent";
  const tools = subagentToolCount(subagent);
  return (
    <header
      data-testid="subagent-breadcrumb"
      className={cn("shrink-0 space-y-1 px-4 py-2", inMain && "[[data-under-titlebar=true]_&]:mt-10")}
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="min-w-0 truncate text-body font-semibold">{name}</h2>
        {onBack && (
          <Button variant="ghost" size="sm" onClick={onBack}>
            <ArrowUpLeft className="size-3.5" aria-hidden />
            Open parent
          </Button>
        )}
      </div>
      {subagent.description && subagent.description !== name && (
        <p className="truncate text-label text-subtle-foreground" title={subagent.description}>
          {subagent.description}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-label text-subtle-foreground">
        <StatusIndicator showLabel status={SUBAGENT_STATUS[subagent.status]} label={subagentStatusLabel(subagent)} />
        {subagent.agentType && subagent.agentType.toLowerCase() !== name.toLowerCase() && <span>{subagent.agentType}</span>}
        <TickingText
          active={isRunning(subagent)}
          className="tabular-nums"
          compute={(now) => delegationElapsedLabel([subagent], now)}
        />
        <span className="tabular-nums">{tools} {tools === 1 ? "tool" : "tools"}</span>
        <SubagentUsage view={subagent} />
      </div>
    </header>
  );
}
