import { Meter } from "@/components/ui/meter";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import type { GitCloneProgress } from "@/tauri/events";

interface CloneProgressRowProps {
  /** Latest parsed clone progress, or `null` before the first event. */
  progress: GitCloneProgress | null;
  className?: string;
}

/**
 * Progress readout for an in-flight `git clone`: a phase label + percent,
 * a thin determinate meter (an indeterminate pulse when the percent is
 * unknown), and the raw throughput detail ("12.00 MiB | 1.20 MiB/s").
 *
 * Before any event arrives (`progress === null`) it shows a reassuring
 * "Cloning…" pulse so a slow connection never looks hung.
 */
export function CloneProgressRow({ progress, className }: CloneProgressRowProps) {
  const phase = progress?.phase ?? "Cloning";
  const percent = progress?.percent ?? null;
  const detail = progress?.detail ?? "";
  const determinate = percent !== null;

  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <div className="flex items-center gap-2 text-label">
        <Spinner className="size-3 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 font-medium text-foreground">{phase}…</span>
        {determinate && (
          <span className="text-caption tabular-nums text-subtle-foreground">{percent}%</span>
        )}
      </div>

      {determinate ? (
        <Meter value={percent} label="Clone progress" className="w-full" trackClassName="w-full" />
      ) : (
        <div className="h-1 w-full overflow-hidden rounded-full bg-line-strong">
          <div className="h-full w-full rounded-full bg-muted-foreground motion-safe:animate-pulse" />
        </div>
      )}

      <p className="min-h-4 truncate font-mono text-caption text-subtle-foreground">
        {detail || "This can take a while on slow connections…"}
      </p>
    </div>
  );
}
