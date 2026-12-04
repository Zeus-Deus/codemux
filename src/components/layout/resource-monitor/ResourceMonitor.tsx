import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownNarrowWide, Cpu, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  activateTerminalSession,
  getResourceMetrics,
} from "@/tauri/commands";
import { toast } from "@/lib/toast";
import type {
  ResourceDiskMetrics,
  ResourceDiskRole,
  ResourceSessionMetrics,
} from "@/tauri/types";
import {
  selectShowResourceMonitor,
  useSyncedSettingsStore,
} from "@/stores/synced-settings-store";
import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";
import { AppResourceSection } from "./AppResourceSection";
import { MetricBadge } from "./MetricBadge";
import type { SortOption, UsageSeverity } from "./types";
import { formatCpu, formatMemory, formatPercent } from "./utils/formatters";
import { createLowDiskNotifier, type LowDiskNotice } from "./utils/low-disk-notifier";
import {
  getDiskSeverity,
  getTrackedHostMemorySeverity,
} from "./utils/resource-severity";
import { WorkspaceResourceSection } from "./WorkspaceResourceSection";

const SORT_LABELS: Record<SortOption, string> = {
  memory: "Memory",
  cpu: "CPU",
  name: "Name",
};

const DISK_LABELS: Record<ResourceDiskRole, string> = {
  app_data: "Codemux data disk",
  workspace: "Workspace disk",
};

const DISK_LOCATIONS: Record<ResourceDiskRole, string> = {
  app_data: "the disk holding Codemux's data",
  workspace: "the active workspace's disk",
};

const NO_DISKS: ResourceDiskMetrics[] = [];

// Module-level so the title bar's several monitor instances, which share one
// query, announce a low disk once between them.
let nextLowDiskNotices = createLowDiskNotifier();

/** Forget which low-disk levels were announced, so tests start clean. */
export function resetLowDiskNoticesForTests(): void {
  nextLowDiskNotices = createLowDiskNotifier();
}

function showLowDiskToast(notice: LowDiskNotice) {
  const free = formatMemory(notice.availableBytes);
  const fire = notice.severity === "high" ? toast.error : toast.warning;
  fire(
    notice.severity === "high" ? "Disk is almost full" : "Disk space is low",
    {
      // Keyed per volume: escalating to "almost full" replaces the warning.
      id: `low-disk-${notice.role}`,
      description: `${free} free on ${DISK_LOCATIONS[notice.role]}. Free up space to avoid failed saves, git operations, and worktree creation.`,
    },
  );
}

function getTrackedMemorySharePercent(
  totalMemory: number,
  hostTotalMemory: number,
): number {
  if (hostTotalMemory <= 0) return 0;
  return (totalMemory / hostTotalMemory) * 100;
}

interface ResourceMonitorProps {
  className?: string;
  variant?: "ghost" | "outline" | "toolbar";
}

/**
 * Title-bar resource monitor: a CPU-chip icon that opens a popover showing
 * how much CPU + memory Codemux and every terminal process tree are using.
 */
export function ResourceMonitor({
  className,
  variant = "ghost",
}: ResourceMonitorProps) {
  const [open, setOpen] = useState(false);
  const [sortOption, setSortOption] = useState<SortOption>("memory");
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(
    new Set(),
  );
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Set<string>>(
    new Set(),
  );

  const enabled = useSyncedSettingsStore(selectShowResourceMonitor);

  const {
    data: snapshot,
    refetch,
    isFetching,
  } = useQuery({
    queryKey: ["resource_metrics"],
    // Closed, only the host share and the severity dot are on screen, so the
    // backend serves a cached summary instead of walking every process.
    queryFn: () => getResourceMetrics(open),
    enabled,
    // Poll fast while the popover is open, slow while it is closed so the
    // tooltip / severity dot stay roughly fresh without wasting work.
    refetchInterval: open ? 2000 : 15000,
  });

  // Opening asks for detail immediately rather than showing the summary's
  // (possibly minute-old) per-process rows until the first 2 s tick.
  useEffect(() => {
    if (open) void refetch();
  }, [open, refetch]);

  const trackedMemorySharePercent = snapshot
    ? getTrackedMemorySharePercent(
        snapshot.total_memory,
        snapshot.host.total_memory,
      )
    : 0;

  const hostShareSeverity = getTrackedHostMemorySeverity(
    trackedMemorySharePercent,
  );
  const shareBarColorClass =
    hostShareSeverity === "high"
      ? "bg-bad"
      : hostShareSeverity === "elevated"
        ? "bg-warning"
        : "bg-muted-foreground";

  const disks = snapshot?.disks ?? NO_DISKS;
  useEffect(() => {
    for (const notice of nextLowDiskNotices(disks)) showLowDiskToast(notice);
  }, [disks]);
  const diskSeverity = disks.reduce<UsageSeverity>((worst, disk) => {
    const severity = getDiskSeverity(disk.available_bytes, disk.total_bytes);
    return severity === "high" || worst === "normal" ? severity : worst;
  }, "normal");

  const totalUsage = useMemo(
    () => ({
      cpu: snapshot?.total_cpu ?? 0,
      memory: snapshot?.total_memory ?? 0,
    }),
    [snapshot],
  );

  if (!enabled) return null;

  const getSessionName = (session: ResourceSessionMetrics): string =>
    session.title ?? `Terminal ${session.session_id.slice(0, 8)}`;

  const navigateToWorkspace = (workspaceId: string) => {
    activateWorkspaceInteraction(workspaceId).catch(console.error);
    setOpen(false);
  };

  const navigateToSession = (sessionId: string) => {
    void activateTerminalSession(sessionId);
    setOpen(false);
  };

  const toggleProject = (projectId: string) => {
    setCollapsedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const toggleWorkspace = (workspaceId: string) => {
    setCollapsedWorkspaces((prev) => {
      const next = new Set(prev);
      if (next.has(workspaceId)) next.delete(workspaceId);
      else next.add(workspaceId);
      return next;
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip delayDuration={150}>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              variant={variant}
              size="icon-sm"
              aria-label="Resource monitor"
              aria-description={
                diskSeverity === "normal" ? undefined : "Disk space is low"
              }
              className={cn("relative text-muted-foreground", className)}
            >
              {/* Explicit 14px: `size="icon-sm"` sets no `[&_svg]` size, so
                  dropping this would fall through to the button base's
                  `size-4` and silently grow the glyph 14→16px — in the
                  legacy title bar too. 14px also matches the neighbouring
                  titlebar glyphs (PanelLeft/PanelRight, preset tiles). */}
              <Cpu className="size-3.5" />
              {diskSeverity !== "normal" && (
                <span
                  aria-hidden
                  data-testid="resource-monitor-disk-dot"
                  className={cn(
                    "absolute top-1 right-1 size-1.5 rounded-full",
                    diskSeverity === "high" ? "bg-bad" : "bg-warning",
                  )}
                />
              )}
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {snapshot
            ? `Resources · ${formatMemory(snapshot.total_memory)}${
                diskSeverity === "normal" ? "" : " · Disk space low"
              }`
            : "Resource monitor"}
        </TooltipContent>
      </Tooltip>

      <PopoverContent align="end" className="w-[28rem] overflow-hidden p-0 pb-1.5">
        <div className="px-3.5 pt-3 pb-2">
          <div className="flex items-center justify-between">
            <h4 className="text-body font-semibold text-foreground">
              Resources
            </h4>
            <div className="flex items-center gap-0.5">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="flex items-center gap-1 h-6 px-1.5 rounded-sm text-label text-muted-foreground hover:text-foreground hover:bg-sel transition-colors duration-150"
                    aria-label="Sort workspaces"
                  >
                    <ArrowDownNarrowWide className="size-3.5" />
                    <span>{SORT_LABELS[sortOption]}</span>
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-40">
                  <DropdownMenuRadioGroup
                    value={sortOption}
                    onValueChange={(value) =>
                      setSortOption(value as SortOption)
                    }
                  >
                    <DropdownMenuRadioItem value="memory">
                      Memory
                    </DropdownMenuRadioItem>
                    <DropdownMenuRadioItem value="cpu">
                      CPU
                    </DropdownMenuRadioItem>
                    <DropdownMenuRadioItem value="name">
                      Name
                    </DropdownMenuRadioItem>
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
              <button
                type="button"
                onClick={() => refetch()}
                aria-busy={isFetching}
                className="size-6 inline-flex items-center justify-center rounded-sm text-muted-foreground hover:text-foreground hover:bg-sel transition-colors duration-150"
                aria-label="Refresh metrics"
              >
                <RefreshCw
                  className={cn("size-3.5", isFetching && "animate-spin")}
                />
              </button>
            </div>
          </div>

          {snapshot && (
            <>
              <div className="mt-3 grid grid-cols-3 gap-4">
                <MetricBadge
                  label="CPU"
                  value={formatCpu(snapshot.total_cpu)}
                  tooltip="Sum of CPU used by Codemux and monitored terminal process trees. Over 100% means multiple CPU cores are busy."
                />
                <MetricBadge
                  label="Memory"
                  value={formatMemory(snapshot.total_memory)}
                  tooltip="Resident memory used by Codemux and monitored terminal process trees. If this keeps climbing, a workspace process may be retaining memory."
                />
                <MetricBadge
                  label="RAM share"
                  value={formatPercent(trackedMemorySharePercent)}
                  tooltip="Percent of total system RAM used by monitored Codemux resources only (not all apps)."
                />
              </div>
              <Tooltip delayDuration={150}>
                <TooltipTrigger asChild>
                  <div
                    className="mt-3 h-1 w-full overflow-hidden rounded-full bg-line-strong"
                    role="progressbar"
                    aria-label="System RAM share"
                    aria-valuenow={Math.round(trackedMemorySharePercent)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div
                      className={cn(
                        "h-full rounded-full transition-[width] duration-300",
                        shareBarColorClass,
                      )}
                      style={{
                        width: `${Math.min(100, Math.max(0, trackedMemorySharePercent))}%`,
                      }}
                    />
                  </div>
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={6}>
                  Codemux uses {formatPercent(trackedMemorySharePercent)} of
                  system RAM
                </TooltipContent>
              </Tooltip>
              {disks.length > 0 && (
                <div className="mt-3 flex flex-col gap-1">
                  {disks.map((disk) => (
                    <DiskRow key={disk.role} disk={disk} />
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        <div className="max-h-[50vh] overflow-y-auto">
          {snapshot && (
            <AppResourceSection app={snapshot.app} totalUsage={totalUsage} />
          )}

          {snapshot && (
            <WorkspaceResourceSection
              workspaces={snapshot.workspaces}
              sortOption={sortOption}
              collapsedProjects={collapsedProjects}
              toggleProject={toggleProject}
              collapsedWorkspaces={collapsedWorkspaces}
              toggleWorkspace={toggleWorkspace}
              navigateToWorkspace={navigateToWorkspace}
              navigateToSession={navigateToSession}
              getSessionName={getSessionName}
            />
          )}

          {snapshot && snapshot.workspaces.length === 0 && (
            <div className="px-3.5 py-6 text-center text-label text-muted-foreground">
              No active terminal sessions
            </div>
          )}

          {!snapshot && (
            <div className="px-3.5 py-6 text-center text-label text-muted-foreground">
              Loading…
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** One volume's free space; tinted once it crosses a disk threshold. */
function DiskRow({ disk }: { disk: ResourceDiskMetrics }) {
  const severity = getDiskSeverity(disk.available_bytes, disk.total_bytes);
  return (
    <div
      data-testid={`resource-disk-${disk.role}`}
      className="flex items-center justify-between gap-2 text-label"
    >
      <span className="flex items-center gap-1.5 text-muted-foreground">
        {DISK_LABELS[disk.role]}
        {severity !== "normal" && (
          <span
            role="img"
            aria-label={severity === "high" ? "Disk almost full" : "Disk space low"}
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              severity === "high" ? "bg-bad" : "bg-warning",
            )}
          />
        )}
      </span>
      <span
        className={cn(
          "tabular-nums",
          severity === "high"
            ? "text-bad"
            : severity === "elevated"
              ? "text-warning"
              : "text-foreground",
        )}
      >
        {formatMemory(disk.available_bytes)} free of{" "}
        {formatMemory(disk.total_bytes)}
      </span>
    </div>
  );
}
