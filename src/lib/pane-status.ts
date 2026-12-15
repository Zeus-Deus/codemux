import type {
  PaneStatus,
  ActivePaneStatus,
  AgentChatProviderKind,
  PaneNodeSnapshot,
  SurfaceSnapshot,
} from "@/tauri/types";
import { leafPaneIds } from "@/lib/pane-navigation";

const STATUS_PRIORITY: Record<PaneStatus, number> = {
  idle: 0,
  review: 1,
  monitoring: 2,
  working: 3,
  permission: 4,
};

export function statusRank(status: ActivePaneStatus | null | undefined): number {
  return status ? STATUS_PRIORITY[status] : 0;
}

export const STATUS_LABEL: Record<ActivePaneStatus, string> = {
  working: "Working",
  permission: "Needs you",
  monitoring: "Monitoring",
  review: "Done · review",
};

export const STATUS_TEXT_CLASS: Record<ActivePaneStatus, string> = {
  working: "text-status-working",
  permission: "text-status-attention",
  monitoring: "text-status-monitoring",
  review: "text-status-open",
};

export const STATUS_DOT_CLASS: Record<ActivePaneStatus, string> = {
  working: "bg-status-working",
  permission: "bg-status-attention motion-safe:animate-pulse",
  monitoring: "bg-status-monitoring",
  review: "bg-status-open",
};

export function pickHigherStatus(
  a: PaneStatus | undefined,
  b: PaneStatus | undefined,
): PaneStatus {
  const pa = a ? STATUS_PRIORITY[a] : 0;
  const pb = b ? STATUS_PRIORITY[b] : 0;
  return pa >= pb ? (a ?? "idle") : (b ?? "idle");
}

export function getHighestPriorityStatus(
  statuses: Iterable<PaneStatus | undefined>,
): ActivePaneStatus | null {
  let best: PaneStatus = "idle";
  for (const s of statuses) {
    if (!s || s === "idle") continue;
    if (s === "permission") return "permission";
    best = pickHigherStatus(best, s);
  }
  return best === "idle" ? null : (best as ActivePaneStatus);
}

export function getWorkspaceStatus(
  surfaces: SurfaceSnapshot[],
  paneStatuses: Record<string, PaneStatus>,
): ActivePaneStatus | null {
  const statuses = surfaces.flatMap((s) =>
    leafPaneIds(s.root).map((id) => paneStatuses[id]),
  );
  return getHighestPriorityStatus(statuses);
}

function collectProviders(
  node: PaneNodeSnapshot,
  out: AgentChatProviderKind[],
): void {
  if (node.kind === "split") {
    for (const child of node.children) collectProviders(child, out);
    return;
  }
  if (node.kind === "agent_chat" && node.provider && !out.includes(node.provider)) {
    out.push(node.provider);
  }
}

export function getWorkspaceProviders(
  surfaces: SurfaceSnapshot[],
): AgentChatProviderKind[] {
  const out: AgentChatProviderKind[] = [];
  for (const s of surfaces) collectProviders(s.root, out);
  return out;
}
