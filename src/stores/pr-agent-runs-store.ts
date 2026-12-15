import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";

const STORAGE_KEY = "codemux:pr-agent-runs:v1";

export const MAX_RUNS = 200;

export type AgentRunKind = "failing-check" | "review-thread" | "conflicts";

export interface AgentRunRecord {
  id: string;
  prRef: string;
  projectRoot: string;
  prNumber: number;
  kind: AgentRunKind;
  summary: string;
  promptNotSent?: boolean;
  workspaceId: string;
  workspaceTitle: string;
  threadTabId: string | null;
  createdAt: number;
  files?: number;
  additions?: number;
  deletions?: number;
}

interface AgentRunsState {
  runs: AgentRunRecord[];
  record: (run: AgentRunRecord) => void;
  annotate: (
    id: string,
    stats: Pick<AgentRunRecord, "files" | "additions" | "deletions">,
  ) => void;
  clear: () => void;
}

export const usePrAgentRunsStore = create<AgentRunsState>()(
  persist(
    (set) => ({
      runs: [],
      record: (run) =>
        set((s) => ({
          runs: [run, ...s.runs.filter((r) => r.id !== run.id)].slice(0, MAX_RUNS),
        })),
      annotate: (id, stats) =>
        set((s) => ({
          runs: s.runs.map((r) => (r.id === id ? { ...r, ...stats } : r)),
        })),
      clear: () => set({ runs: [] }),
    }),
    {
      name: STORAGE_KEY,
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({ runs: s.runs.slice(0, MAX_RUNS) }),
    },
  ),
);

export function prRefKey(repoSlug: string | null, prNumber: number): string {
  return `${repoSlug ?? ""}#${prNumber}`;
}

export function selectRunsForPr(
  runs: AgentRunRecord[],
  pr: { prRef: string; projectRoot: string; prNumber: number },
): AgentRunRecord[] {
  return runs
    .filter(
      (r) =>
        r.prRef === pr.prRef ||
        (r.projectRoot === pr.projectRoot && r.prNumber === pr.prNumber),
    )
    .sort((a, b) => a.createdAt - b.createdAt);
}
