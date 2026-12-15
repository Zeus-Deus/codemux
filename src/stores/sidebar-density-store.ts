import { create } from "zustand";
import type { ActivePaneStatus, WorkspaceSnapshot } from "@/tauri/types";

export const SETTLED_FADE_MS = 60 * 60 * 1000;

export const PERMISSION_BLOCKER_FALLBACK = "Waiting for your input";

export function permissionBlockerText(_workspace: WorkspaceSnapshot): string {
  return PERMISSION_BLOCKER_FALLBACK;
}

export interface StatusMark {
  status: ActivePaneStatus;
  at: number;
}

export interface ShippedRecord {
  prNumber: number;
  issueNumber?: number;
  title?: string;
}

interface WorkHistory {
  signature: string;
  lastIssueNumber: number | null;
  baseline: ShippedRecord | null;
  shipped: ShippedRecord[];
}

export interface WorkObservation {
  issueNumber: number | null;
  issueTitle: string | null;
  prNumber: number | null;
  prState: string | null;
}

interface SidebarDensityStore {
  statusSince: Record<string, StatusMark>;
  settledAt: Record<string, number>;
  lastSeenAt: Record<string, number>;
  workHistory: Record<string, WorkHistory>;
  observeStatus: (workspaceId: string, status: ActivePaneStatus | null) => void;
  observeWork: (workspaceId: string, obs: WorkObservation) => void;
  markSeen: (workspaceId: string) => void;
}

export const useSidebarDensityStore = create<SidebarDensityStore>(
  (set, get) => ({
    statusSince: {},
    settledAt: {},
    lastSeenAt: {},
    workHistory: {},
    observeStatus: (workspaceId, status) => {
      const prev = get().statusSince[workspaceId]?.status ?? null;
      if (prev === status) return;
      const now = Date.now();
      set((s) => {
        const statusSince = { ...s.statusSince };
        if (status === null) {
          delete statusSince[workspaceId];
        } else {
          statusSince[workspaceId] = { status, at: now };
        }
        const settledAt =
          status === "review"
            ? { ...s.settledAt, [workspaceId]: now }
            : s.settledAt;
        return { statusSince, settledAt };
      });
    },
    observeWork: (workspaceId, obs) => {
      const signature = `${obs.issueNumber ?? ""}|${obs.prNumber ?? ""}|${obs.prState ?? ""}`;
      const existing = get().workHistory[workspaceId];
      if (existing && existing.signature === signature) return;

      set((s) => {
        const prev = s.workHistory[workspaceId];
        const lastIssueNumber = prev?.lastIssueNumber ?? null;
        let baseline = prev?.baseline ?? null;
        let shipped = prev?.shipped ?? [];
        const merged = (obs.prState ?? "").toLowerCase() === "merged";

        const issueMovedOn =
          lastIssueNumber != null &&
          obs.issueNumber != null &&
          obs.issueNumber !== lastIssueNumber;
        if (issueMovedOn && baseline) {
          if (!shipped.some((r) => r.prNumber === baseline!.prNumber)) {
            shipped = [...shipped, baseline];
          }
          baseline = null;
        }

        if (
          merged &&
          obs.prNumber != null &&
          baseline?.prNumber !== obs.prNumber &&
          !shipped.some((r) => r.prNumber === obs.prNumber)
        ) {
          baseline = {
            prNumber: obs.prNumber,
            ...(obs.issueNumber != null ? { issueNumber: obs.issueNumber } : {}),
            ...(obs.issueTitle != null ? { title: obs.issueTitle } : {}),
          };
        }

        return {
          workHistory: {
            ...s.workHistory,
            [workspaceId]: {
              signature,
              lastIssueNumber: obs.issueNumber ?? lastIssueNumber,
              baseline,
              shipped,
            },
          },
        };
      });
    },
    markSeen: (workspaceId) =>
      set((s) => ({
        lastSeenAt: { ...s.lastSeenAt, [workspaceId]: Date.now() },
      })),
  }),
);

export function isReviewExpanded(
  settledAt: number | undefined,
  lastSeenAt: number | undefined,
  now: number = Date.now(),
): boolean {
  if (settledAt == null) return false;
  const seenSinceReview = lastSeenAt != null && lastSeenAt >= settledAt;
  return !seenSinceReview && now - settledAt < SETTLED_FADE_MS;
}

export function isRetiredPr(
  shipped: ShippedRecord[] | undefined,
  prNumber: number | null | undefined,
): boolean {
  if (prNumber == null || !shipped) return false;
  return shipped.some((r) => r.prNumber === prNumber);
}

export function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const totalHours = Math.floor(totalMin / 60);
  if (totalHours < 24) {
    const mins = totalMin % 60;
    return mins > 0 ? `${totalHours}h${mins}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d${hours}h` : `${days}d`;
}
