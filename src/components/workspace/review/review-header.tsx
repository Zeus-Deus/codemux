import { useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ChevronDown, MoreHorizontal } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { toast } from "@/lib/toast";
import { copyToClipboard } from "@/lib/clipboard";
import { normalizePrState, PrStatusIcon } from "@/components/github/pr-status-icon";
import type { PullRequestInfo } from "@/tauri/types";
import type { ProviderPresentation } from "@/lib/source-control";
import {
  groupDigits,
  relativeAge,
  tzMeta,
  tzMetaNum,
  tzPanelTitle,
} from "./review-ui";

/** The state word beside its icon. The icon carries the state's colour
 *  (the same one the sidebar's PR icon uses); the word stays in ink. */
const STATE_WORD: Record<string, string> = {
  open: "Open",
  draft: "Draft",
  merged: "Merged",
  closed: "Closed",
};

/**
 * The header's branch control, for surfaces that are not standing in
 * the branch — i.e. the Pull Requests page.
 *
 * The panel doesn't pass one: it is nearly always already in the branch,
 * and a Check out button there would offer to do something that is
 * already done.
 */
export interface CheckoutControl {
  /** A workspace already has this branch: Switch to it rather than
   *  cutting a second worktree for the same branch. */
  hasWorkspace: boolean;
  onCheckOut: () => void;
  onCopyBranch: () => void;
  busy?: boolean;
}

interface Props {
  pr: PullRequestInfo;
  provider: ProviderPresentation;
  /** `owner/name`, when the checkout could name it. */
  repoSlug: string | null;
  /** True when the workspace is standing in the PR's head branch — the
   *  panel says so instead of offering a Check out button. */
  checkedOutHere: boolean;
  checkout?: CheckoutControl;
  onRefresh: () => void;
}

export function ReviewHeader({
  pr,
  provider,
  repoSlug,
  checkedOutHere,
  checkout,
  onRefresh,
}: Props) {
  const [menuOpen, setMenuOpen] = useState(false);
  const state = pr.is_draft && pr.state === "OPEN" ? "draft" : normalizePrState(pr.state) ?? "open";
  const age = relativeAge(pr.updated_at);

  const openInBrowser = () => {
    openUrl(pr.url).catch((err) => toast.failure("Couldn't open the link", err));
  };

  const copyUrl = async () => {
    if (await copyToClipboard(pr.url)) toast.success("Link copied");
    else toast.error("Couldn't copy the link");
  };

  return (
    <div
      className="flex flex-col gap-1.5 pt-2 pr-2.5 pb-3 pl-4.5"
      data-testid="review-header"
    >
      <div className="flex min-h-7 items-center gap-2">
        <span
          className={cn("flex shrink-0 items-center gap-1.5 font-medium text-foreground", tzMeta)}
          data-testid="pr-state-pill"
        >
          <PrStatusIcon state={state} />
          {STATE_WORD[state] ?? STATE_WORD.open}
        </span>
        <span className={cn("shrink-0 font-mono text-subtle-foreground", tzMetaNum)}>
          {provider.sigil}
          {pr.number}
        </span>
        {repoSlug && (
          <span data-review-repo className={cn("min-w-0 truncate text-subtle-foreground", tzMetaNum)}>{repoSlug}</span>
        )}
        <span className="flex-1" />
        {checkedOutHere && (
          <span
            className={cn("shrink-0 text-subtle-foreground", tzMeta)}
            data-testid="checked-out-here"
          >
            Checked out here
          </span>
        )}
        {!checkedOutHere && checkout?.hasWorkspace && (
          <span
            className={cn("shrink-0 text-subtle-foreground", tzMeta)}
            data-testid="checked-out-elsewhere"
          >
            Checked out
          </span>
        )}
        {!checkedOutHere && checkout && (
          <span className="flex shrink-0 items-center overflow-hidden rounded-control shadow-[inset_0_0_0_1px_var(--color-line-strong)]">
            {/* One click still checks out. The caret is a second target
                rather than a wrapper around the first, so the common
                action never costs two clicks. */}
            <button
              type="button"
              className={cn(
                "h-7 border-0 pr-1.5 pl-2.5 font-medium text-foreground transition-colors duration-100 hover:bg-sel disabled:text-subtle-foreground",
                tzMeta,
              )}
              data-testid="detail-checkout"
              disabled={checkout.busy}
              onClick={checkout.onCheckOut}
            >
              {checkout.hasWorkspace ? "Switch" : "Check out"}
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Check out options"
                  className="flex h-7 items-center border-0 pr-2 pl-0.5 text-muted-foreground transition-colors duration-100 hover:bg-sel"
                >
                  <ChevronDown className="size-3.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44">
                <DropdownMenuItem onSelect={checkout.onCheckOut}>
                  {checkout.hasWorkspace
                    ? "Switch to its workspace"
                    : "Check out in a worktree"}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={openInBrowser}>
                  Open in browser
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={checkout.onCopyBranch}
                  disabled={!pr.head_branch}
                >
                  Copy branch name
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        )}
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Pull request actions"
              className="flex size-6.5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground data-[state=open]:bg-sel"
            >
              <MoreHorizontal className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-40">
            <DropdownMenuItem onSelect={openInBrowser}>Open in browser</DropdownMenuItem>
            <DropdownMenuItem onSelect={copyUrl}>Copy URL</DropdownMenuItem>
            <DropdownMenuItem onSelect={onRefresh}>Refresh</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Two lines maximum: past that a title stops being a title and
          starts pushing the checks below the fold. */}
      <h2
        className={cn(
          "line-clamp-2 pr-2 font-semibold leading-snug text-foreground",
          tzPanelTitle,
        )}
        title={pr.title}
      >
        {pr.title}
      </h2>

      <div
        className={cn(
          "flex flex-wrap items-center gap-x-1.5 gap-y-1 text-muted-foreground",
          tzMetaNum,
        )}
      >
        {pr.author && <span className="font-medium text-foreground">{pr.author}</span>}
        {age && <span>updated {age}</span>}
        {pr.changed_files != null && (
          <span className="ml-1.5">
            {pr.changed_files} {pr.changed_files === 1 ? "file" : "files"}
          </span>
        )}
        {pr.additions != null && (
          <span className="font-mono text-ok">+{groupDigits(pr.additions)}</span>
        )}
        {pr.deletions != null && (
          <span className="font-mono text-bad">−{groupDigits(pr.deletions)}</span>
        )}
      </div>

      <div
        className={cn(
          "flex min-w-0 items-center gap-1.5 pr-2 font-mono text-subtle-foreground",
          tzMetaNum,
        )}
      >
        <span className="shrink-0">{pr.base_branch ?? "main"}</span>
        <span className="shrink-0">←</span>
        {/* Truncated from the LEFT: the tail of a branch name is what
            identifies it, the `agent/` prefix is not. */}
        <span
          dir="rtl"
          className="min-w-0 flex-1 truncate text-left"
          title={pr.head_branch ?? ""}
        >
          &lrm;{pr.head_branch ?? ""}
        </span>
      </div>
    </div>
  );
}
