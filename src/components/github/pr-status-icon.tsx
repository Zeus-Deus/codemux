import { GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export type PrStatusState = "open" | "merged" | "closed" | "draft";

interface IconSpec {
  Icon: LucideIcon;
  colorCls: string;
}

const STATE_TO_ICON: Record<PrStatusState, IconSpec> = {
  merged: { Icon: GitMerge, colorCls: "text-accent-violet" },
  open: { Icon: GitPullRequest, colorCls: "text-status-open" },
  closed: { Icon: GitPullRequestClosed, colorCls: "text-bad" },
  draft: { Icon: GitPullRequestDraft, colorCls: "text-muted-foreground" },
};

/** Deferred-color variant of `STATE_TO_ICON` for the sidebar's parked rows.
 *  A settled row is history: it rests grayed out and only lights up under the
 *  pointer (or keyboard focus), so its PR badge starts neutral and picks the
 *  state color up on hover. Same colors as `STATE_TO_ICON` — only the timing
 *  differs. The variants name the settled row's own group (`group/settled` in
 *  `sidebar-inbox.tsx`) and are written out in full because Tailwind only
 *  sees class names that appear literally in the source. Keep the hues in
 *  lockstep with `STATE_TO_ICON` above —
 *  they are one palette, and a state that drifts
 *  here shows up as a PR that changes color when you point at it. */
const STATE_TO_SETTLED_HOVER: Record<PrStatusState, string> = {
  merged:
    "group-hover/settled:text-accent-violet group-focus-within/settled:text-accent-violet",
  open: "group-hover/settled:text-status-open group-focus-within/settled:text-status-open",
  closed:
    "group-hover/settled:text-bad group-focus-within/settled:text-bad",
  draft:
    "group-hover/settled:text-muted-foreground group-focus-within/settled:text-muted-foreground",
};

const STATE_TO_RECEDED_CARD_HOVER: Record<PrStatusState, string> = {
  merged:
    "group-hover/card:text-accent-violet group-focus-within/card:text-accent-violet",
  open: "group-hover/card:text-status-open group-focus-within/card:text-status-open",
  closed:
    "group-hover/card:text-bad group-focus-within/card:text-bad",
  draft:
    "group-hover/card:text-muted-foreground group-focus-within/card:text-muted-foreground",
};

export function prStatusSettledHoverClass(state: string | null | undefined): string | null {
  const normalized = normalizePrState(state);
  if (!normalized) return null;
  return STATE_TO_SETTLED_HOVER[normalized];
}

export function prStatusRecededCardHoverClass(
  state: string | null | undefined,
): string | null {
  const normalized = normalizePrState(state);
  if (!normalized) return null;
  return STATE_TO_RECEDED_CARD_HOVER[normalized];
}

/** Text-only color for a PR state — no background/border, for a value
 *  rendered inline in a detail row (the Context Row popover's "Pull
 *  request" row). Same color-per-state as `STATE_TO_ICON`
 *  above, just without their chip chrome. */
export function prStatusTextClass(state: string | null | undefined): string | null {
  const normalized = normalizePrState(state);
  if (!normalized) return null;
  return STATE_TO_ICON[normalized].colorCls;
}

export function normalizePrState(state: string | null | undefined): PrStatusState | null {
  if (!state) return null;
  const lower = state.toLowerCase();
  if (lower === "open" || lower === "merged" || lower === "closed" || lower === "draft") {
    return lower;
  }
  return null;
}

export function isPrOnCurrentBranch(
  prHeadBranch: string | null | undefined,
  gitBranch: string | null | undefined,
): boolean {
  if (!prHeadBranch || !gitBranch) return true;
  return prHeadBranch === gitBranch;
}

interface Props {
  state: string | null | undefined;
  size?: number;
  className?: string;
}

export function PrStatusIcon({ state, size = 3.5, className }: Props) {
  const normalized = normalizePrState(state);
  if (!normalized) return null;
  const { Icon, colorCls } = STATE_TO_ICON[normalized];
  return (
    <Icon size={size * 4} className={cn(colorCls, className)} />
  );
}

export function humanizePrState(state: string | null | undefined): string | null {
  const normalized = normalizePrState(state);
  if (!normalized) return null;
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}
