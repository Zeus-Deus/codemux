import type { CheckInfo, PrTimelineEvent, PullRequestInfo } from "@/tauri/types";
import type { AgentRunRecord } from "@/stores/pr-agent-runs-store";
import { checkState, plural } from "@/components/workspace/review/review-ui";

export type TimelineFilter = "everything" | "host";

export interface ChecksSummary {
  passed: number;
  failed: number;
  running: number;
  total: number;
  sentence: string;
  spinning: boolean;
}

export type TimelineEntry =
  | { type: "host"; id: string; at: number | null; event: PrTimelineEvent }
  | { type: "agent"; id: string; at: number; run: AgentRunRecord }
  | { type: "checks"; id: string; at: number; checks: ChecksSummary };

function timeOf(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

export function summarizeChecks(checks: CheckInfo[]): ChecksSummary | null {
  if (checks.length === 0) return null;
  let passed = 0;
  let failed = 0;
  let running = 0;
  for (const check of checks) {
    const state = checkState(check.conclusion, check.status);
    if (state === "pass") passed++;
    else if (state === "fail") failed++;
    else if (state === "running") running++;
  }

  const parts: string[] = [];
  if (passed > 0) parts.push(`${plural(passed, "check")} passed`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (running > 0) parts.push(`${running} running`);
  if (parts.length === 0) parts.push(`${plural(checks.length, "check")} reported`);

  return {
    passed,
    failed,
    running,
    total: checks.length,
    sentence: parts.join(", "),
    spinning: running > 0,
  };
}

export interface BuildTimelineArgs {
  pr: PullRequestInfo;
  events: PrTimelineEvent[];
  runs: AgentRunRecord[];
  checks: CheckInfo[];
  filter: TimelineFilter;
}

export function buildTimeline({
  pr,
  events,
  runs,
  checks,
  filter,
}: BuildTimelineArgs): TimelineEntry[] {
  const openedAt = timeOf(pr.created_at);

  const commitCount = events.filter((e) => e.kind === "committed").length || null;

  const opened: TimelineEntry = {
    type: "host",
    id: "opened",
    at: openedAt,
    event: {
      id: "opened",
      actor: pr.author ?? null,
      created_at: pr.created_at ?? null,
      kind: "opened",
      commits: commitCount,
    },
  };

  const hostEntries: TimelineEntry[] = events.map((event) => ({
    type: "host",
    id: event.id,
    at: timeOf(event.created_at),
    event,
  }));

  const agentEntries: TimelineEntry[] =
    filter === "host"
      ? []
      : runs.map((run) => ({
          type: "agent",
          id: run.id,
          at: run.createdAt,
          run,
        }));

  let lastKnown = openedAt ?? 0;
  const dated = [...hostEntries, ...agentEntries].map((entry, index) => {
    if (entry.at != null) lastKnown = entry.at;
    return { entry, index, sortAt: entry.at ?? lastKnown };
  });

  dated.sort((a, b) => a.sortAt - b.sortAt || a.index - b.index);

  const out: TimelineEntry[] = [opened, ...dated.map((d) => d.entry)];

  const summary = summarizeChecks(checks);
  if (summary) {
    out.push({ type: "checks", id: "checks", at: Date.now(), checks: summary });
  }
  return out;
}
