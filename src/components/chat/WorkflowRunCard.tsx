import { CodeBlock, CodeBlockContent, CodeBlockCopyButton, CodeBlockHeader, CodeBlockTitle } from "@/components/ui/code-block";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  ChevronRight,
  FileCode,
  XCircle,
} from "lucide-react";

import { Spinner } from "@/components/ui/spinner";
import { Meter } from "@/components/ui/meter";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  buildPermissionUpdate,
} from "@/lib/agent-chat/permission-rules";
import { formatElapsed } from "@/lib/agent-chat/subagents";
import { workflowRunStats } from "@/lib/agent-chat/workflows";
import type { PermissionRequestItem, WorkflowRunItem } from "@/lib/agent-chat/types";
import { cn } from "@/lib/utils";
import type { ApprovalDecision } from "@/tauri/events";
import { useUIStore } from "@/stores/ui-store";
import { useDismissOnDisconnect } from "./use-dismiss-on-disconnect";
import { AskActions, AskResolvedLine, AskSection, AskTitle } from "./ask";

interface Props {
  item: WorkflowRunItem;
  /** Resolved from the thread's messages by matching
   *  `item.approvalRequestId` — same lookup pattern as ToolCallCard's
   *  `approval` prop. `null` once resolved or when no gate applies. */
  approval: PermissionRequestItem | null;
  onDecide: (decision: ApprovalDecision) => void;
  /** Active workspace id, for the "Open panel" affordance
   *  (`useUIStore.getState().setRightPanelTab(workspaceId, "orchestration")`).
   *  `null`/absent makes the open-panel actions inert rather than throw. */
  workspaceId?: string | null;
}

/**
 * Orchestration card for a `Workflow` tool run (design
 * `workflow-orchestration.dc.html`). One of four shapes depending on
 * `item.status`:
 *
 *   pending_approval → ember-tinted approval card (planned phases,
 *                       usage caution, Run once / Always / View script / Deny)
 *   running           → clickable inline progress line (shimmer phase
 *                       label, agents-active count, bottom progress bar)
 *   completed         → green summary row
 *   failed / stopped  → attention / muted summary row
 *
 * Rendered full-width (no avatar gutter) by MessageList, mirroring
 * SubagentsCard's `subagent_run` treatment.
 */
export function WorkflowRunCard({ item, approval, onDecide, workspaceId }: Props) {
  const openPanel = useCallback(() => {
    if (!workspaceId) return;
    useUIStore.getState().setRightPanelTab(workspaceId, "orchestration");
  }, [workspaceId]);

  switch (item.status) {
    case "pending_approval":
      return (
        <WorkflowApprovalCard item={item} approval={approval} onDecide={onDecide} />
      );
    case "running":
      return <WorkflowRunningRow item={item} onOpenPanel={openPanel} />;
    case "completed":
    case "failed":
    case "stopped":
      return <WorkflowSummaryRow item={item} onOpenPanel={openPanel} />;
  }
}

// ---------------------------------------------------------------------------
// Approval card
// ---------------------------------------------------------------------------

type WorkflowChoice = "once" | "always" | "deny";

export const WORKFLOW_DENIED_MESSAGE = "User denied the workflow.";

/** The approval's cost warning, from what the script actually declares. The
 *  agent count is unknown until the run starts, so it is never invented. */
export function workflowCostLabel(item: WorkflowRunItem): string {
  const phases = item.plannedPhases.length;
  const scope =
    item.agentCount != null
      ? `Spawns ${item.agentCount} agent${item.agentCount === 1 ? "" : "s"}`
      : phases > 0
        ? `Runs agents in parallel across ${phases} phase${phases === 1 ? "" : "s"}`
        : "Runs agents in parallel";
  return `${scope} · higher token use than a normal turn.`;
}

function WorkflowApprovalCard({
  item,
  approval,
  onDecide,
}: {
  item: WorkflowRunItem;
  approval: PermissionRequestItem | null;
  onDecide: (decision: ApprovalDecision) => void;
}) {
  const [scriptOpen, setScriptOpen] = useState(false);
  useDismissOnDisconnect(scriptOpen, setScriptOpen);
  // Same synchronous in-flight guard ToolCallCard's ApprovalFooter uses:
  // the parent only flips `approval.resolution` to `responding` after the
  // IPC round-trips, so a double-click in the same tick could otherwise
  // dispatch twice.
  const dispatchedRef = useRef(false);
  const [pressed, setPressed] = useState<WorkflowChoice | null>(null);
  const resolutionState = approval?.resolution.state;
  const isResponding = resolutionState === "responding";

  // A decision that fails to send puts the request back to `pending`; the
  // buttons must work again then instead of staying silently dead.
  useEffect(() => {
    if (resolutionState === "responding") return;
    dispatchedRef.current = false;
    setPressed(null);
  }, [resolutionState]);

  const decide = (choice: WorkflowChoice, decision: ApprovalDecision) => {
    if (dispatchedRef.current) return;
    dispatchedRef.current = true;
    setPressed(choice);
    onDecide(decision);
  };

  const runOnce = () => decide("once", { decision: "allow" });
  const runAlways = () => {
    const updatedPermissions = buildPermissionUpdate("project", {
      toolName: "Workflow",
    });
    decide("always", {
      decision: "allow",
      ...(updatedPermissions ? { updated_permissions: updatedPermissions } : {}),
    });
  };
  const deny = () =>
    decide("deny", { decision: "deny", message: WORKFLOW_DENIED_MESSAGE });
  const busy = isResponding || pressed !== null;

  return (
    <AskSection
      data-testid="workflow-approval-card"
      aria-label="Workflow approval from the agent"
    >
      <div className="flex flex-col gap-1">
        <AskTitle>Run as a workflow?</AskTitle>
        <p className="pl-6 text-body-sm text-muted-foreground">
          Claude wrote a script to orchestrate this — you can read it before
          running.
        </p>
      </div>

      {item.plannedPhases.length > 0 && (
        <ol className="flex flex-col gap-1.5">
          {item.plannedPhases.map((phase, i) => (
            <li
              key={`${phase.title}-${i}`}
              className="flex items-baseline gap-2.5 text-body-sm"
            >
              <span className="w-4 shrink-0 text-subtle-foreground tabular-nums">
                {i + 1}.
              </span>
              <span className="min-w-0 flex-1 text-foreground">
                {phase.title}
              </span>
              {phase.detail && (
                <span className="font-mono text-label text-muted-foreground">
                  {phase.detail}
                </span>
              )}
            </li>
          ))}
        </ol>
      )}

      <div className="flex items-center gap-2.5 text-label text-muted-foreground">
        <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
        <span className="flex-1">{workflowCostLabel(item)}</span>
      </div>

      <AskActions>
        <Button
          type="button"
          size="sm"
          onClick={runOnce}
          disabled={busy}
        >
          {pressed === "once" ? "Starting…" : "Run once"}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={runAlways}
          disabled={busy}
        >
          {pressed === "always" ? "Starting…" : "Always for this project"}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setScriptOpen(true)}
        >
          View script
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={deny}
          disabled={busy}
        >
          {pressed === "deny" ? "Denying…" : "Deny"}
        </Button>
      </AskActions>

      {isResponding && (
        <AskResolvedLine outcome="pending">Submitting decision…</AskResolvedLine>
      )}

      <Dialog open={scriptOpen} onOpenChange={setScriptOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{item.name ?? "Workflow script"}</DialogTitle>
            <DialogDescription>
              {item.description ??
                "The script Claude wrote to orchestrate this workflow."}
            </DialogDescription>
          </DialogHeader>
          <CodeBlock>
            <CodeBlockHeader>
              <CodeBlockTitle>
                <FileCode />
                workflow.js
              </CodeBlockTitle>
              {item.script ? <CodeBlockCopyButton value={item.script} /> : null}
            </CodeBlockHeader>
            <CodeBlockContent className="max-h-[60vh] whitespace-pre-wrap break-words">
              {item.script ?? "No script available."}
            </CodeBlockContent>
          </CodeBlock>
        </DialogContent>
      </Dialog>
    </AskSection>
  );
}

// ---------------------------------------------------------------------------
// Running row
// ---------------------------------------------------------------------------

function WorkflowRunningRow({
  item,
  onOpenPanel,
}: {
  item: WorkflowRunItem;
  onOpenPanel: () => void;
}) {
  // No wall-clock tick here: the running row shows phase / agent / progress
  // stats, all derived from `item`. `elapsedMs` is the only `now`-dependent
  // field and this row never renders it, so the old 1 Hz `setNow` re-render
  // changed nothing on screen.
  const stats = workflowRunStats(item);
  const phaseIdx = Math.min(
    stats.currentPhaseIndex,
    Math.max(stats.phasesTotal - 1, 0),
  );
  const currentPhase = item.phases[phaseIdx] ?? null;
  const phaseLabel =
    currentPhase?.title ||
    currentPhase?.detail ||
    item.description ||
    item.name ||
    "Working";
  const activeAgents = countRunningAgents(item);
  const phaseOrdinal = stats.phasesTotal > 0 ? phaseIdx + 1 : 0;
  const progressPct =
    stats.phasesTotal > 0
      ? Math.round((stats.phasesDone / stats.phasesTotal) * 100)
      : 0;

  const statusLine = [
    phaseOrdinal > 0 ? `Phase ${phaseOrdinal} of ${stats.phasesTotal}` : null,
    phaseLabel,
    activeAgents > 0
      ? `${activeAgents} agent${activeAgents === 1 ? "" : "s"} active`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      data-testid="workflow-run-card"
      data-status="running"
      role="button"
      tabIndex={0}
      onClick={onOpenPanel}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpenPanel();
        }
      }}
      className="group/workflow -mx-2 flex cursor-pointer flex-col gap-1.5 rounded-sm px-2 py-1.5 transition-colors duration-100 hover:bg-sel focus-visible:outline-2 focus-visible:outline-ring"
    >
      <div className="flex min-w-0 items-center gap-2.5 text-body-sm">
        <span className="flex size-4 shrink-0 items-center justify-center">
          <Spinner className="size-3 text-foreground" immediate role="presentation" aria-hidden />
        </span>
        <span className="shrink-0 font-medium text-foreground">
          Workflow running
        </span>
        <span className="min-w-0 flex-1 overflow-hidden">
          <span className="shimmer block truncate text-muted-foreground">
            {statusLine}
          </span>
        </span>
        <span
          data-testid="workflow-open-panel"
          className="flex shrink-0 items-center gap-1 text-label font-medium text-muted-foreground group-hover/workflow:text-foreground"
        >
          Open panel
          <ChevronRight className="size-3" aria-hidden />
        </span>
      </div>
      <Meter
        value={progressPct}
        max={100}
        label="Workflow progress"
        className="pl-6.5"
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Summary row (completed / failed / stopped)
// ---------------------------------------------------------------------------

function WorkflowSummaryRow({
  item,
  onOpenPanel,
}: {
  item: WorkflowRunItem;
  onOpenPanel: () => void;
}) {
  const stats = workflowRunStats(item);
  const agents = item.agentCount ?? stats.agents;
  const phases = Math.max(item.plannedPhases.length, item.phases.length);
  const elapsed = formatElapsed(stats.elapsedMs);
  const tokens = formatCompactTokens(stats.tokens);

  const label =
    item.status === "completed"
      ? "Workflow complete"
      : item.status === "failed"
        ? "Workflow failed"
        : "Workflow stopped";
  const Icon =
    item.status === "completed"
      ? CheckCircle2
      : item.status === "failed"
        ? XCircle
        : Ban;
  const iconClass =
    item.status === "completed"
      ? "text-ok"
      : item.status === "failed"
        ? "text-bad"
        : "text-subtle-foreground";

  return (
    <div
      data-testid="workflow-run-card"
      data-status={item.status}
      role="button"
      tabIndex={0}
      onClick={onOpenPanel}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpenPanel();
        }
      }}
      title={`${agents} agents · ${phases} phases · ${tokens} tokens · ${elapsed}`}
      className="group/workflow -mx-2 flex cursor-pointer items-center gap-2.5 rounded-sm px-2 py-1.5 text-body-sm transition-colors duration-100 hover:bg-sel focus-visible:outline-2 focus-visible:outline-ring"
    >
      <span className="flex size-4 shrink-0 items-center justify-center">
        <Icon className={cn("size-3.5", iconClass)} aria-hidden />
      </span>
      <span className="min-w-0 flex-1 text-muted-foreground group-hover/workflow:text-foreground">
        {label} · {agents} agent{agents === 1 ? "" : "s"} · {phases} phase
        {phases === 1 ? "" : "s"} · {elapsed}
      </span>
      <span className="flex shrink-0 items-center gap-1 text-label font-medium text-muted-foreground group-hover/workflow:text-foreground">
        View run
        <ChevronRight className="size-3" aria-hidden />
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Count of currently-running agents across every phase of THIS run —
 *  scoped counterpart to `countRunningWorkflowAgents` (which sums across
 *  every workflow run in a thread). */
function countRunningAgents(item: WorkflowRunItem): number {
  let n = 0;
  for (const phase of item.phases) {
    for (const agent of phase.agents) {
      if (agent.status === "running") n += 1;
    }
  }
  return n;
}

/** "12K" / "2.9M" style compact token count. Values under 1000 render as
 *  plain integers; K/M values drop a trailing ".0". */
export function formatCompactTokens(n: number): string {
  if (n < 1000) return String(Math.max(0, Math.round(n)));
  if (n < 1_000_000) return `${trimTrailingZero(n / 1000)}K`;
  return `${trimTrailingZero(n / 1_000_000)}M`;
}

function trimTrailingZero(v: number): string {
  const rounded = Math.round(v * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

