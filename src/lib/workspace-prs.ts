import {
  isPrOnCurrentBranch,
  normalizePrState,
  type PrStatusState,
} from "@/components/github/pr-status-icon";
import type { WorkspacePrRef, WorkspaceSnapshot } from "@/tauri/types";
import { providerRef, type ProviderPresentation } from "@/lib/source-control";

export type { WorkspacePrRef };

export function workspacePrs(
  workspace: Pick<
    WorkspaceSnapshot,
    "prs" | "pr_number" | "pr_state" | "pr_url" | "pr_head_branch"
  >,
): WorkspacePrRef[] {
  if (workspace.prs && workspace.prs.length > 0) return workspace.prs;
  if (workspace.pr_number == null || !workspace.pr_state) return [];
  return [
    {
      number: workspace.pr_number,
      state: workspace.pr_state,
      url: workspace.pr_url ?? "",
      head_branch: workspace.pr_head_branch ?? null,
    },
  ];
}

export interface PrSetSummary {
  total: number;
  open: number;
  draft: number;
  merged: number;
  closed: number;
  state: PrStatusState | null;
  allSettled: boolean;
}

export function prSetSummary(prs: readonly WorkspacePrRef[]): PrSetSummary {
  let open = 0;
  let draft = 0;
  let merged = 0;
  let closed = 0;
  for (const pr of prs) {
    switch (normalizePrState(pr.state)) {
      case "open":
        open += 1;
        break;
      case "draft":
        draft += 1;
        break;
      case "merged":
        merged += 1;
        break;
      case "closed":
        closed += 1;
        break;
      default:
        break;
    }
  }
  const total = open + draft + merged + closed;
  const state: PrStatusState | null =
    open > 0
      ? "open"
      : draft > 0
        ? "draft"
        : merged > 0
          ? "merged"
          : closed > 0
            ? "closed"
            : null;
  return {
    total,
    open,
    draft,
    merged,
    closed,
    state,
    allSettled: total > 0 && open === 0 && draft === 0,
  };
}

export function prsDescribeThisCheckout(
  prs: readonly WorkspacePrRef[],
  gitBranch: string | null | undefined,
): boolean {
  if (prs.length === 0) return isPrOnCurrentBranch(null, gitBranch);
  return prs.every((pr) => {
    switch (pr.source) {
      case "worktree":
        return (
          pr.checkout_branch != null &&
          isPrOnCurrentBranch(pr.checkout_branch, gitBranch)
        );
      case "side_branch":
        return false;
      default:
        return isPrOnCurrentBranch(pr.head_branch, gitBranch);
    }
  });
}

export function stackedOn(
  pr: WorkspacePrRef,
  prs: readonly WorkspacePrRef[],
): WorkspacePrRef | null {
  if (!pr.base_branch) return null;
  return (
    prs.find(
      (other) =>
        other.number !== pr.number && other.head_branch === pr.base_branch,
    ) ?? null
  );
}

export function prSetLabel(
  provider: ProviderPresentation,
  prs: readonly WorkspacePrRef[],
  summary: PrSetSummary,
  state: PrStatusState | null = summary.state,
): string {
  if (summary.total <= 1) {
    const primary = prs[0];
    return primary
      ? `${provider.nounTitle} ${providerRef(provider, primary.number)} — ${state}`
      : `${provider.nounTitle} — ${state}`;
  }
  const primary = prs[0];
  const opens = primary
    ? `. Opens ${providerRef(provider, primary.number)}`
    : "";
  const count = isSingleStack(prs)
    ? `Stack of ${summary.total} ${provider.nounPlural}`
    : `${summary.total} ${provider.nounPlural}`;
  return `${count} — ${prSetComposition(summary)}${opens}`;
}

export function stackOrder(prs: readonly WorkspacePrRef[]): WorkspacePrRef[] {
  const children = new Map<number, WorkspacePrRef[]>();
  const roots: WorkspacePrRef[] = [];
  for (const pr of prs) {
    const parent = stackedOn(pr, prs);
    if (parent) {
      const siblings = children.get(parent.number) ?? [];
      siblings.push(pr);
      children.set(parent.number, siblings);
    } else {
      roots.push(pr);
    }
  }
  const ordered: WorkspacePrRef[] = [];
  const seen = new Set<number>();
  const visit = (pr: WorkspacePrRef) => {
    if (seen.has(pr.number)) return;
    seen.add(pr.number);
    ordered.push(pr);
    for (const child of children.get(pr.number) ?? []) visit(child);
  };
  for (const root of roots) if (children.has(root.number)) visit(root);
  for (const root of roots) visit(root);
  for (const pr of prs) visit(pr);
  return ordered;
}

export function stackGroups(prs: readonly WorkspacePrRef[]): WorkspacePrRef[][] {
  const rootOf = (pr: WorkspacePrRef): number => {
    let cursor = pr;
    const path = [cursor.number];
    for (;;) {
      const parent = stackedOn(cursor, prs);
      if (!parent) return cursor.number;
      const loopStart = path.indexOf(parent.number);
      if (loopStart !== -1) {
        return Math.min(...path.slice(loopStart));
      }
      path.push(parent.number);
      cursor = parent;
    }
  };
  const groups = new Map<number, WorkspacePrRef[]>();
  for (const pr of stackOrder(prs)) {
    const root = rootOf(pr);
    const group = groups.get(root);
    if (group) group.push(pr);
    else groups.set(root, [pr]);
  }
  return [...groups.values()];
}

export function isSingleStack(prs: readonly WorkspacePrRef[]): boolean {
  return prs.length > 1 && stackGroups(prs).length === 1;
}

export function prSetComposition(summary: PrSetSummary): string {
  const parts: string[] = [];
  if (summary.open > 0) parts.push(`${summary.open} open`);
  if (summary.draft > 0) parts.push(`${summary.draft} draft`);
  if (summary.merged > 0) parts.push(`${summary.merged} merged`);
  if (summary.closed > 0) parts.push(`${summary.closed} closed`);
  return parts.join(", ");
}

