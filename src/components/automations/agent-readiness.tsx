import { Spinner } from "@/components/ui/spinner";
import { StatusSymbol } from "@/components/ui/status-indicator";

import { cn } from "@/lib/utils";
import {
  providerReadiness,
  type ProbedProviderHealth,
} from "@/stores/provider-health-store";
import type { AgentChatProviderKind } from "@/tauri/types";

export type AutomationAgent = "claude" | "codex";

export const AUTOMATION_AGENTS: ReadonlyArray<{
  value: AutomationAgent;
  label: string;
}> = [
  { value: "claude", label: "Claude Code" },
  { value: "codex", label: "Codex" },
];

/** Stable list for `useProbedProviderHealth`. */
export const AUTOMATION_PROVIDERS: readonly AgentChatProviderKind[] =
  AUTOMATION_AGENTS.map((a) => a.value);

export type AutomationAgentHealth = Partial<
  Record<AgentChatProviderKind, ProbedProviderHealth>
>;

/**
 * The agent a new automation should start on: the first one that is ready
 * on this machine, or Claude Code when none is. `null` while a probe is
 * still running, so the form does not switch agents twice.
 */
export function preferredAutomationAgent(
  health: AutomationAgentHealth,
): AutomationAgent | null {
  if (AUTOMATION_AGENTS.some((a) => health[a.value]?.pending !== false)) {
    return null;
  }
  const ready = AUTOMATION_AGENTS.find((a) => {
    const report = health[a.value]?.report;
    return report != null && providerReadiness(report) === "ready";
  });
  return ready?.value ?? "claude";
}

/** True when the local probe says the agent cannot run as-is (missing or
 *  signed out). Unknown and unverified count as usable. */
export function agentBlocked(
  health: AutomationAgentHealth,
  agent: string,
): boolean {
  const report = health[agent as AgentChatProviderKind]?.report;
  if (!report) return false;
  const readiness = providerReadiness(report);
  return readiness === "not_ready" || readiness === "not_installed";
}

/**
 * Whether the chosen agent can run here, under the Agent field. Local
 * agents are probed; a remote host's agents can't be checked from this
 * machine, so the row says so instead of guessing.
 */
export function AgentReadinessRow({
  agent,
  local,
  health,
}: {
  agent: string;
  local: boolean;
  health: AutomationAgentHealth;
}) {
  const label =
    AUTOMATION_AGENTS.find((a) => a.value === agent)?.label ?? agent;

  if (!local) {
    return (
      <p
        data-testid="automation-agent-readiness"
        data-readiness="unknown"
        className="text-label leading-[18px] text-subtle-foreground"
      >
        {label} sign-in on a remote host is checked when the automation runs.
      </p>
    );
  }

  const probe = health[agent as AgentChatProviderKind];
  if (!probe || probe.pending) {
    return (
      <div
        data-testid="automation-agent-readiness"
        data-readiness="checking"
        className="flex items-center gap-1.5 text-label leading-[18px] text-subtle-foreground"
      >
        <Spinner className="size-3" aria-hidden />
        Checking {label} on this machine…
      </div>
    );
  }
  if (!probe.report) return null;

  const readiness = providerReadiness(probe.report);
  const blocked = readiness === "not_ready" || readiness === "not_installed";
  const message =
    readiness === "ready"
      ? `${label} is installed and signed in on this machine.`
      : (probe.report.message ?? `${label} is not ready on this machine.`);

  return (
    <div
      data-testid="automation-agent-readiness"
      data-readiness={readiness}
      className="flex items-start gap-1.5 text-label leading-[18px]"
    >
      <StatusSymbol
        status={readiness === "ready" ? "done" : blocked ? "needs-you" : "idle"}
        size="sm"
        labelled={false}
        className="mt-[3px]"
      />
      <span
        className={cn(
          "min-w-0 select-text",
          blocked ? "font-medium text-needs-you" : "text-subtle-foreground",
        )}
      >
        {message}
      </span>
    </div>
  );
}
