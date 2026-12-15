import { useState, useEffect, useCallback, useMemo, memo } from "react";
import { Button } from "@/components/ui/button";
import {
  AlertCircle,
  Check,
  Circle,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  X,
} from "lucide-react";
import { listIncomingPrs } from "@/tauri/commands";
import { checkOutPr } from "@/lib/pr-checkout";
import { useAppStore } from "@/stores/app-store";
import { useUIStore } from "@/stores/ui-store";
import { openUrl } from "@tauri-apps/plugin-opener";
import { toast } from "@/lib/toast";
import type { IncomingPrItem, WorkspaceSnapshot } from "@/tauri/types";
import {
  changeRequestListUrl,
  providerRef,
  resolveProvider,
  type ProviderPresentation,
} from "@/lib/source-control";
import { cn } from "@/lib/utils";
import { tzBody, tzMeta, tzRowTitle } from "./review-ui";
import { PanelHeader } from "@/components/ui/panel-header";

// ── Module-level cache ──
//
// On a repo with thousands of change requests the CLI shell-out is the
// expensive part — even with the new 15s backend timeout we don't want
// to re-run it every time the user toggles into the Review tab. A
// 30-second TTL keyed by (cwd, baseBranch) makes re-mounts feel
// instant while still picking up new ones on a normal browse cadence.
// `refreshKey` (bumped by the parent on commit/push events) bypasses
// the cache by forcing a fresh fetch.
const INCOMING_CACHE_TTL_MS = 30_000;
type CacheKey = string;
interface CacheEntry { value: IncomingPrItem[]; ts: number; }
const incomingCache = new Map<CacheKey, CacheEntry>();
const cacheKey = (cwd: string, base: string): CacheKey => `${cwd}\0${base}`;

export function _resetIncomingPrsCache(): void {
  incomingCache.clear();
}

function formatRelativeTime(dateStr: string): string {
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 1) return "just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return date.toLocaleDateString();
}

function ChecksIndicator({ status }: { status: string | null }) {
  if (!status) return null;
  switch (status) {
    case "success":
      return <Check className="size-3 text-ok" />;
    case "failure":
      return <X className="size-3 text-bad" />;
    case "pending":
      return <Circle className="size-3 fill-needs-you text-needs-you" />;
    default:
      return null;
  }
}

const REVIEW_LABELS: Record<string, { label: string; cls: string }> = {
  APPROVED: { label: "Approved", cls: "text-ok" },
  CHANGES_REQUESTED: { label: "Changes", cls: "text-bad" },
};

interface RowProps {
  pr: IncomingPrItem;
  projectRoot: string;
  existingWs: WorkspaceSnapshot | null;
  provider: ProviderPresentation;
}

function IncomingPrRowImpl({ pr, projectRoot, existingWs, provider }: RowProps) {
  const handleView = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (pr.url) openUrl(pr.url);
  };

  const handleCheckout = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await checkOutPr({
        projectRoot,
        headBranch: pr.head_branch,
        prNumber: pr.number,
        existingWorkspaceId: existingWs?.workspace_id ?? null,
      });
    } catch (err) {
      console.warn("[incoming-prs] checkout failed:", err);
      toast.failure("Couldn't check out the pull request", err);
    }
  };

  const openOnPage = () => {
    useUIStore.getState().setShowPullRequests(true, {
      projectRoot,
      number: pr.number,
    });
  };

  const review = pr.review_decision ? REVIEW_LABELS[pr.review_decision] : null;

  return (
    <div
      className="group px-2.5 py-2 hover:bg-sel rounded-sm transition-colors duration-150 cursor-default min-w-0"
      onClick={openOnPage}
    >
      <div className="flex items-center gap-1.5 min-w-0 h-5.5">
        <ChecksIndicator status={pr.checks_status} />
        <span
          className={cn(
            "text-subtle-foreground font-mono tabular-nums shrink-0",
            tzBody,
          )}
        >
          {providerRef(provider, pr.number)}
        </span>
        <span
          className={cn(
            "truncate flex-1 min-w-0",
            tzRowTitle,
            pr.is_draft ? "italic text-muted-foreground" : "text-foreground",
          )}
        >
          {pr.title}
        </span>
        {pr.is_draft && (
          <span className={cn("shrink-0 text-subtle-foreground", tzMeta)}>Draft</span>
        )}
        {review && (
          <span className={cn("shrink-0", tzMeta, review.cls)}>{review.label}</span>
        )}
      </div>

      <div className="flex items-center gap-1.5 mt-1 min-w-0 h-5.5">
        <span className={cn("text-subtle-foreground shrink-0", tzMeta)}>{pr.author}</span>
        {pr.head_branch && (
          <span
            className={cn("text-subtle-foreground font-mono truncate min-w-0", tzMeta)}
          >
            {pr.head_branch}
          </span>
        )}

        <span
          data-testid="incoming-pr-action-slot"
          className="relative ml-auto flex h-5.5 w-[136px] shrink-0 items-center justify-end"
        >
          <span className="flex items-center gap-1.5 tabular-nums group-hover:invisible">
            {pr.additions != null && pr.additions > 0 && (
              <span className={cn("font-mono text-ok", tzMeta)}>+{pr.additions}</span>
            )}
            {pr.deletions != null && pr.deletions > 0 && (
              <span className={cn("font-mono text-bad", tzMeta)}>
                &minus;{pr.deletions}
              </span>
            )}
            {pr.updated_at && (
              <span className={cn("text-subtle-foreground", tzMeta)}>
                {formatRelativeTime(pr.updated_at)}
              </span>
            )}
          </span>

          <span className="invisible absolute inset-y-0 right-0 flex items-center gap-0.5 group-hover:visible">
            <Button
              size="xs"
              variant="ghost"
              tabIndex={-1}
              className={cn("text-muted-foreground hover:text-foreground", tzMeta)}
              onClick={handleView}
              title={`View on ${provider.name}`}
            >
              <ExternalLink className="size-3 mr-0.5" />
              View
            </Button>
            {pr.head_branch && (
              <Button
                size="xs"
                variant="ghost"
                tabIndex={-1}
                className={cn(
                  "text-muted-foreground hover:text-foreground",
                  tzMeta,
                )}
                onClick={handleCheckout}
                title={existingWs ? "Switch to workspace" : "Checkout in new worktree"}
              >
                <GitBranch className="size-3 mr-0.5" />
                {existingWs ? "Switch" : "Checkout"}
              </Button>
            )}
          </span>
        </span>
      </div>
    </div>
  );
}

const IncomingPrRow = memo(IncomingPrRowImpl);

interface Props {
  cwd: string;
  baseBranch: string;
  projectRoot: string;
  providerKind?: string | null;
  refreshKey: number;
}

export function IncomingPrsView({
  cwd,
  baseBranch,
  projectRoot,
  providerKind,
  refreshKey,
}: Props) {
  const provider = resolveProvider(providerKind);
  const cached = incomingCache.get(cacheKey(cwd, baseBranch));
  const cacheFresh = cached != null && Date.now() - cached.ts < INCOMING_CACHE_TTL_MS;
  const [prs, setPrs] = useState<IncomingPrItem[]>(cacheFresh ? cached!.value : []);
  const [loading, setLoading] = useState(!cacheFresh);
  const [error, setError] = useState<string | null>(null);

  const workspaces = useAppStore((s) => s.appState?.workspaces);
  const wsByBranch = useMemo(() => {
    const m = new Map<string, WorkspaceSnapshot>();
    if (!workspaces) return m;
    for (const w of workspaces) {
      if (w.project_root === projectRoot && w.git_branch) {
        m.set(w.git_branch, w);
      }
    }
    return m;
  }, [workspaces, projectRoot]);

  const fetchPrs = useCallback(async (force: boolean) => {
    if (!force) {
      const hit = incomingCache.get(cacheKey(cwd, baseBranch));
      if (hit && Date.now() - hit.ts < INCOMING_CACHE_TTL_MS) {
        setPrs(hit.value);
        setLoading(false);
        setError(null);
        return;
      }
    }
    setLoading(true);
    setError(null);
    try {
      const result = await listIncomingPrs(cwd, baseBranch);
      setPrs(result);
      incomingCache.set(cacheKey(cwd, baseBranch), { value: result, ts: Date.now() });
    } catch (err) {
      console.warn("[incoming-prs] fetch failed:", err);
      setError(String(err));
      setPrs([]);
    } finally {
      setLoading(false);
    }
  }, [cwd, baseBranch]);

  useEffect(() => {
    // refreshKey > 0 is an explicit invalidation from the parent
    // (commit/push/etc.) — bypass the cache in that case.
    fetchPrs(refreshKey > 0);
  }, [fetchPrs, refreshKey]);

  return (
    <div className="flex flex-col">
      <PanelHeader className="gap-0 pl-2.5 pr-1">
        <span className={cn("font-medium text-muted-foreground truncate", tzBody)}>
          {provider.nounTitleCase}s
        </span>
        {!loading && prs.length > 0 && (
          <span className={cn("ml-1.5 tabular-nums text-subtle-foreground", tzMeta)}>
            {prs.length}
          </span>
        )}
      </PanelHeader>

      <div className="px-1.5 pt-1.5 pb-3">
        {error && (
          <div
            className={cn(
              "mx-1.5 mb-2 flex items-start gap-1.5 rounded-sm bg-bad-soft px-2.5 py-2 text-bad",
              tzBody,
            )}
          >
            <AlertCircle className="size-3 mt-0.5 shrink-0" />
            <span className="break-words">{error}</span>
          </div>
        )}

        {loading && (
          <div className="flex flex-col gap-2 px-2 py-2">
            {[1, 2, 3].map((i) => (
              <div key={i} className="motion-safe:animate-pulse flex gap-2">
                <div className="h-3 w-6 bg-muted rounded-sm" />
                <div className="h-3 flex-1 bg-muted rounded-sm" />
                <div className="h-3 w-12 bg-muted rounded-sm" />
              </div>
            ))}
          </div>
        )}

        {!loading && !error && prs.length === 0 && (
          <div className="flex flex-col items-center justify-center py-10 text-muted-foreground">
            <GitPullRequest className="mb-2 size-5 text-subtle-foreground" />
            <p className={tzBody}>No open {provider.nounPlural}</p>
          </div>
        )}

        {!loading && prs.length > 0 && (
          <div className="flex flex-col gap-0.5">
            {prs.map((pr) => (
              <IncomingPrRow
                key={pr.number}
                pr={pr}
                projectRoot={projectRoot}
                existingWs={(pr.head_branch && wsByBranch.get(pr.head_branch)) || null}
                provider={provider}
              />
            ))}
            {prs.length >= 50 && (
              <button
                className={cn(
                  "text-subtle-foreground hover:text-foreground px-2.5 py-1.5 mt-1 transition-colors duration-150 text-left",
                  tzMeta,
                )}
                onClick={() => {
                  const repoUrl = changeRequestListUrl(provider, prs[0]?.url);
                  if (repoUrl) openUrl(repoUrl);
                }}
              >
                View all on {provider.name} &rarr;
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
