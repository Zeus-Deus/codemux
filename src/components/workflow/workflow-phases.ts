import type { SubagentView, WorkflowRunItem } from "@/lib/agent-chat/types";

export interface CombinedPhase {
  title: string;
  detail: string | null;
  agents: SubagentView[];
}

export function combinePhases(run: WorkflowRunItem): CombinedPhase[] {
  const live = run.phases;
  const liveTitles = new Set(live.map((p) => p.title));
  const queued: CombinedPhase[] = run.plannedPhases
    .filter((p) => !liveTitles.has(p.title))
    .map((p) => ({ title: p.title, detail: p.detail, agents: [] }));
  return [...live, ...queued];
}

export interface AgentContext {
  agent: SubagentView;
  phaseIndex: number;
  phaseTitle: string;
  agentIndex: number;
  agentsInPhase: number;
}

export function findAgentContext(run: WorkflowRunItem, agentId: string): AgentContext | null {
  const phases = combinePhases(run);
  for (let pi = 0; pi < phases.length; pi++) {
    const idx = phases[pi].agents.findIndex((a) => a.id === agentId);
    if (idx >= 0) {
      return {
        agent: phases[pi].agents[idx],
        phaseIndex: pi + 1,
        phaseTitle: phases[pi].title,
        agentIndex: idx + 1,
        agentsInPhase: phases[pi].agents.length,
      };
    }
  }
  return null;
}
