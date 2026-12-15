import { ArrowRight, Bot, ChevronDown, HelpCircle, Lightbulb, ListTree, X } from "lucide-react";
import { ContribBoundary, ContribRender } from "@/contrib/react/boundary";
import { usePluginToolRenderer } from "@/contrib/tool-renderers";
import { memo, useContext, useEffect, useState } from "react";

import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
  type TraceStatus,
} from "@/components/ui/trace";
import { presentationToolName } from "@/lib/agent-chat/native-tool-call";
import type { SubagentRunItem, SubagentView } from "@/lib/agent-chat/types";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { useUIStore } from "@/stores/ui-store";
import { subagentMetaLine, subagentRowTitle } from "@/lib/agent-chat/subagents";

import { SubagentUsage } from "./SubagentUsage";
import { SubagentNavigationContext, subagentClickProps, type OpenSubagent } from "./subagent-navigation";

import type { ActivityStep, WorkEntry } from "./transcript-slots";
import { TickingText } from "./TickingText";
import { ToolCallBody } from "./ToolCallBodies";
import {
  isSubagentRun,
  stepStatus,
  subagentPreview,
  subagentRunMeta,
  subagentRunStatus,
  traceStepDescription,
  traceStepTitle,
  workLogTotals,
  type StepStatus,
  type WorkLogTotals,
} from "./activity-steps";
import { StepElapsed } from "./StepElapsed";
import { toolIcon } from "./tool-visuals";

export const WORK_LOG_HISTORY_WINDOW = 10;

const META_CLASS = "text-label tabular-nums";

const NESTED_CONTENT_CLASS = "ml-0 border-l-0 pl-6";

const LINE_TONE_CLASS = cn(
  "[&_[data-slot=trace-line][data-status=running]]:font-medium [&_[data-slot=trace-line][data-status=running]]:text-foreground",
  "[&_[data-slot=trace-line][data-status=error]]:text-muted-foreground [&_[data-slot=trace-collapsible-trigger]:has([data-status=error])]:text-muted-foreground",
  "[&_[data-slot=trace-collapsible-trigger]:hover_[data-slot=trace-line][data-status=error]]:text-foreground",
  "[&_[data-slot=trace-line][data-status=pending]]:text-subtle-foreground [&_[data-slot=trace-line][data-status=pending]]:opacity-100",
);

export const ActivityBlock = memo(function ActivityBlock({
  items,
  working,
  turnLive = false,
  workspaceId,
  onKeepOpen,
}: {
  items: WorkEntry[];
  working: boolean;
  turnLive?: boolean;
  workspaceId?: string | null;
  onKeepOpen?: (entryId: string, keep: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [expandedStepId, setExpandedStepId] = useState<string | null>(null);
  const { jump } = useContext(SubagentNavigationContext);
  const targeted = jump && items.some((item) => item.id === jump.cardId);
  useEffect(() => {
    if (targeted && jump?.subagentId) {
      setOpen(true);
      setShowAll(true);
    }
  }, [targeted, jump]);

  const latest = items[items.length - 1];
  if (!latest) return null;
  const blockId = items[0].id;
  const keepOpen = (keep: boolean) => {
    if (working || turnLive) onKeepOpen?.(blockId, keep);
  };

  const runs = items.filter(isSubagentRun);

  const renderEntry = (entry: WorkEntry, inHistory = false) => {
    const live = working && !inHistory && entry.id === latest.id;
    if (isSubagentRun(entry)) {
      return (
        <SubagentRunLine
          key={entry.id}
          run={entry}
          workspaceId={workspaceId}
        />
      );
    }
    return (
      <StepLine
        key={entry.id}
        step={entry}
        live={live}
        turnLive={working || turnLive}
        inHistory={inHistory}
        expanded={expandedStepId === entry.id}
        onToggle={(expanding) => {
          setExpandedStepId(expanding ? entry.id : null);
          if (items.length === 1) keepOpen(expanding);
        }}
      />
    );
  };

  let body: React.ReactNode;
  if (items.length === 1) {
    body = renderEntry(latest);
  } else {
    const hiddenCount =
      open && !showAll ? Math.max(0, items.length - WORK_LOG_HISTORY_WINDOW) : 0;
    const totals = workLogTotals(items);
    body = (
      <TraceCollapsible
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) {
            setShowAll(false);
            setExpandedStepId(null);
          }
          keepOpen(next);
        }}
      >
        <TraceCollapsibleTrigger>
          {open ? (
            <TraceLine>
              <TraceIcon>
                <ListTree />
              </TraceIcon>
              <TraceTitle className="font-medium text-foreground">Work log</TraceTitle>
              <TotalsLabel totals={totals} />
            </TraceLine>
          ) : (
            <CollapsedLine entry={latest} live={working} totals={totals} />
          )}
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className={NESTED_CONTENT_CLASS}>
          <Trace>
            {hiddenCount > 0 && (
              <button type="button" onClick={() => setShowAll(true)}>
                <TraceLine className="text-subtle-foreground">
                  <TraceTitle>Show {hiddenCount} earlier</TraceTitle>
                </TraceLine>
              </button>
            )}
            {items.slice(hiddenCount).map((entry) => renderEntry(entry, true))}
          </Trace>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    );
  }

  return (
    <div
      className={cn("-mx-1 select-text px-1 py-0.5", LINE_TONE_CLASS)}
      data-subagent-card={runs[0]?.id}
    >
      {runs.map((run) => (
        <span key={run.id} data-subagent-run-id={run.id} className="hidden" />
      ))}
      <Trace>{body}</Trace>
    </div>
  );
});

function traceStatus(status: StepStatus): TraceStatus | undefined {
  if (status === "running") return "running";
  if (status === "error") return "error";
  return undefined;
}

function StepIcon({ step, running = false }: { step: ActivityStep; running?: boolean }) {
  if (running && step.kind !== "reasoning") {
    return (
      <TraceIcon>
        <Spinner className="size-3" immediate label="Running" />
      </TraceIcon>
    );
  }
  if (step.kind !== "reasoning" && stepStatus(step) === "error") {
    return (
      <TraceIcon>
        <X className="text-bad" />
      </TraceIcon>
    );
  }
  if (step.kind !== "reasoning" && step.status === "unconfirmed") {
    return (
      <TraceIcon title="No completion result was reported">
        <HelpCircle />
      </TraceIcon>
    );
  }
  const Icon = step.kind === "reasoning" ? Lightbulb : toolIcon(presentationToolName(step));
  return (
    <TraceIcon>
      <Icon />
    </TraceIcon>
  );
}

function isLiveThinking(step: ActivityStep, live: boolean): boolean {
  return live && (step.kind === "reasoning" || stepStatus(step) !== "running");
}

function ThinkingLine() {
  return (
    <TraceLine status="running">
      <TraceIcon>
        <Lightbulb />
      </TraceIcon>
      <TraceTitle>Thinking…</TraceTitle>
    </TraceLine>
  );
}

function StepTitle({ step }: { step: ActivityStep }) {
  const { verb, target, argument } = traceStepTitle(step);
  return (
    <TraceTitle>
      {verb}
      {target ? (
        <>
          {verb ? " " : null}
          <span className={cn(step.kind === "reasoning" ? "italic" : "font-mono text-label")}>
            {target}
          </span>
        </>
      ) : null}
      {argument ? (
        <>
          {" "}
          <span className="font-mono text-label text-subtle-foreground">{argument}</span>
        </>
      ) : null}
    </TraceTitle>
  );
}

function CollapsedLine({
  entry,
  live,
  totals,
}: {
  entry: WorkEntry;
  live: boolean;
  totals: WorkLogTotals;
}) {
  const settledTotals = live ? null : <TotalsLabel totals={totals} />;
  if (isSubagentRun(entry)) {
    const status = subagentRunStatus(entry);
    return (
      <TraceLine status={traceStatus(status)}>
        <TraceIcon>
          <Bot />
        </TraceIcon>
        <TraceTitle>
          {status === "running" ? "Running subagents" : "Ran subagents"}{" "}
          <span className="text-subtle-foreground">{subagentPreview(entry.subagents)}</span>
        </TraceTitle>
        {settledTotals}
      </TraceLine>
    );
  }
  if (isLiveThinking(entry, live)) return <ThinkingLine />;
  return (
    <TraceLine status={traceStatus(stepStatus(entry))}>
      <StepIcon step={entry} running={live && stepStatus(entry) === "running"} />
      <StepTitle step={entry} />
      {stepStatus(entry) === "unconfirmed" ? (
        <TraceDescription className={META_CLASS}>outcome unconfirmed</TraceDescription>
      ) : null}
      {settledTotals}
    </TraceLine>
  );
}

function TotalsLabel({ totals }: { totals: WorkLogTotals }) {
  if (!totals.label && totals.failed === 0) return null;
  return (
    <TraceDescription className={META_CLASS}>
      {totals.label}
      {totals.failed > 0 ? (
        <span className="text-bad">
          {totals.label ? " · " : ""}
          {totals.failed} failed
        </span>
      ) : null}
    </TraceDescription>
  );
}

function StepLine({
  step,
  live,
  turnLive,
  inHistory,
  expanded,
  onToggle,
}: {
  step: ActivityStep;
  live: boolean;
  turnLive: boolean;
  inHistory: boolean;
  expanded: boolean;
  onToggle: (expanding: boolean) => void;
}) {
  const status = stepStatus(step);
  const description = traceStepDescription(step);
  const runningLive = turnLive && status === "running";
  const ticking = inHistory && runningLive && step.started_at != null;
  return (
    <TraceCollapsible open={expanded} onOpenChange={onToggle}>
      <TraceCollapsibleTrigger>
        {isLiveThinking(step, live) ? (
          <ThinkingLine />
        ) : (
          <TraceLine status={traceStatus(status)}>
            <StepIcon step={step} running={runningLive} />
            <StepTitle step={step} />
            {ticking ? (
              <StepElapsed step={step} className={cn(META_CLASS, "text-subtle-foreground")} />
            ) : description && !runningLive ? (
              <TraceDescription className={META_CLASS}>{description}</TraceDescription>
            ) : null}
          </TraceLine>
        )}
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className={NESTED_CONTENT_CLASS}>
        {step.kind === "reasoning" ? (
          <p className="whitespace-pre-wrap break-words text-body italic leading-[1.6] text-muted-foreground">
            {step.text}
          </p>
        ) : (
          <StepBody step={step} />
        )}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function StepBody({ step }: { step: Extract<ActivityStep, { kind: "tool_call" }> }) {
  const plugin = usePluginToolRenderer(step.tool_name);
  if (plugin) {
    return (
      <ContribBoundary id={plugin.id} variant="block">
        <ContribRender render={plugin.render} props={{ call: step }} />
      </ContribBoundary>
    );
  }
  return <ToolCallBody item={step} />;
}

function SubagentRunLine({
  run,
  workspaceId,
}: {
  run: SubagentRunItem;
  workspaceId?: string | null;
}) {
  const { open: openSubagent, jump } = useContext(SubagentNavigationContext);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (jump?.cardId === run.id && jump.subagentId) setExpanded(true);
  }, [jump, run.id]);

  const setRightPanelTab = useUIStore((state) => state.setRightPanelTab);
  const status = subagentRunStatus(run);
  const count = run.subagents.length;
  const open: OpenSubagent | undefined = openSubagent ?? (workspaceId
    ? () => setRightPanelTab(workspaceId, "subagents")
    : undefined);
  const groupUsage = run.subagents.reduce<Pick<SubagentView, "totalTokens" | "costUsd">>((usage, agent) => ({
    totalTokens: agent.totalTokens == null ? usage.totalTokens : (usage.totalTokens ?? 0) + agent.totalTokens,
    costUsd: agent.costUsd == null ? usage.costUsd : (usage.costUsd ?? 0) + agent.costUsd,
  }), {});

  if (count === 1) return <SubagentRunButton view={run.subagents[0]} open={open} />;
  return (
    <TraceCollapsible
      open={expanded}
      onOpenChange={setExpanded}
    >
      <TraceCollapsibleTrigger aria-label={`View ${count} subagents`}>
        <TraceLine data-subagent-line status={traceStatus(status)}>
          <TraceIcon><Bot /></TraceIcon>
          <TraceTitle>
            {status === "running" ? "Running" : "Ran"} {count} subagents{" "}
            <span data-subagent-preview className="text-subtle-foreground">{subagentPreview(run.subagents)}</span>
          </TraceTitle>
          <SubagentUsage view={groupUsage} className={cn(META_CLASS, "text-subtle-foreground")} />
          <TickingText
            active={status === "running"}
            className={cn(META_CLASS, "shrink-0 whitespace-nowrap text-subtle-foreground")}
            compute={(now) => subagentRunMeta(run, now)}
          />
          <TraceIcon><ChevronDown className={cn(expanded && "rotate-180")} /></TraceIcon>
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className={NESTED_CONTENT_CLASS}>
        <Trace>
          {run.subagents.map((view) => <SubagentRunButton key={view.id} view={view} open={open} />)}
        </Trace>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function SubagentRunButton({ view, open }: { view: SubagentView; open?: OpenSubagent }) {
  const status = subagentRunStatus({ subagents: [view] });
  const title = subagentRowTitle(view);
  return (
    <button
      type="button"
      disabled={!open}
      aria-label={`Open ${title}`}
      data-subagent-id={view.id}
      className="group/subagents rounded-sm disabled:cursor-default"
      {...subagentClickProps((inMain) => open?.(view.id, inMain))}
    >
      <TraceLine data-subagent-line status={traceStatus(status)}>
        <TraceIcon><Bot /></TraceIcon>
        <TraceTitle>{title}</TraceTitle>
        <SubagentUsage view={view} className={cn(META_CLASS, "text-subtle-foreground")} />
        <TickingText
          active={status === "running"}
          className={cn(META_CLASS, "shrink-0 whitespace-nowrap text-subtle-foreground")}
          compute={(now) => subagentMetaLine(view, now)}
        />
        <TraceIcon>
          <ArrowRight className="size-3 transition-transform duration-150 group-hover/subagents:translate-x-0.5" />
        </TraceIcon>
      </TraceLine>
    </button>
  );
}
