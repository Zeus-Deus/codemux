import type { ProjectGroup } from "@/stores/app-store";
import type { SettledEntry, SnoozeEntry } from "@/stores/sidebar-inbox-store";

export const SETTLED_COLLAPSED_COUNT = 4;

export interface ScopeProjectSections {
  active: ProjectGroup[];
  settled: ProjectGroup[];
}

export function partitionProjectScopes(
  groups: ProjectGroup[],
  settled: SettledEntry[],
  snoozed: SnoozeEntry[],
  activity: Record<string, number>,
): ScopeProjectSections {
  const parkedAt = new Map<string, number>();
  for (const entry of settled) parkedAt.set(entry.id, entry.at);
  for (const entry of snoozed) {
    if (!parkedAt.has(entry.id)) parkedAt.set(entry.id, entry.at);
  }

  const activeRanked: Array<{ group: ProjectGroup; rank: number }> = [];
  const settledRanked: Array<{ group: ProjectGroup; rank: number }> = [];

  for (const group of groups) {
    const workspaces = group.workspaces;
    const allParked =
      workspaces.length > 0 &&
      workspaces.every((ws) => parkedAt.has(ws.workspace_id));

    if (allParked) {
      const rank = Math.max(
        ...workspaces.map((ws) => parkedAt.get(ws.workspace_id) ?? 0),
      );
      settledRanked.push({ group, rank });
    } else {
      const rank = Math.max(
        0,
        ...workspaces.map((ws) => activity[ws.workspace_id] ?? 0),
      );
      activeRanked.push({ group, rank });
    }
  }

  const byRecencyDesc = (
    a: { rank: number },
    b: { rank: number },
  ): number => b.rank - a.rank;

  return {
    active: activeRanked.sort(byRecencyDesc).map((entry) => entry.group),
    settled: settledRanked.sort(byRecencyDesc).map((entry) => entry.group),
  };
}

export function visibleSettledProjects(
  settled: ProjectGroup[],
  opts: {
    expanded: boolean;
    searching: boolean;
    activeProjectPath: string | null;
  },
): ProjectGroup[] {
  if (opts.expanded || opts.searching) return settled;

  const head = settled.slice(0, SETTLED_COLLAPSED_COUNT);
  const { activeProjectPath } = opts;
  if (!activeProjectPath) return head;
  if (head.some((group) => group.projectPath === activeProjectPath)) return head;

  const current = settled.find(
    (group) => group.projectPath === activeProjectPath,
  );
  return current ? [...head, current] : head;
}
