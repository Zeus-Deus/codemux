import { cn } from "@/lib/utils";
import { CountBadge } from "@/components/ui/count-badge";
import { FOOTER_COUNT_BADGE } from "./footer-availability";
import { useMemo } from "react";
import { GitPullRequest, type LucideIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useUIStore } from "@/stores/ui-store";
import { usePrOverview } from "@/lib/pr-overview-query";
import { badgeCount, badgeKeys, badgeLabel } from "@/lib/pr-overview";

export function SidebarPullRequestsButton({
  tooltipSide = "top",
  labeled = false,
  icon: Icon = GitPullRequest,
}: {
  tooltipSide?: "top" | "right";
  icon?: LucideIcon;
  labeled?: boolean;
}) {
  const setShowPullRequests = useUIStore((s) => s.setShowPullRequests);
  const seen = useUIStore((s) => s.prBadgeSeen);
  const { rows, viewerByRoot } = usePrOverview(true);

  const count = useMemo(
    () => badgeCount(badgeKeys(rows, viewerByRoot), new Set(seen)),
    [rows, viewerByRoot, seen],
  );
  const label = count > 0
    ? `Pull requests · ${count} waiting on you`
    : "Pull requests";

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size={labeled ? "sm" : "icon"}
          aria-label={label}
          data-testid="sidebar-pull-requests"
          onClick={() => setShowPullRequests(true)}
          className={cn("relative text-muted-foreground", labeled && "w-full justify-start")}
        >
          <Icon className={labeled ? "size-3.5" : "size-4"} />
          {labeled && "Pull requests"}
          {count > 0 && (
            <CountBadge data-testid="sidebar-pull-requests-badge" className={FOOTER_COUNT_BADGE}>
              {badgeLabel(count)}
            </CountBadge>
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent side={tooltipSide}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}
