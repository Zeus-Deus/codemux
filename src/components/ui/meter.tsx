import { cn } from "@/lib/utils";

const TONE = {
  default: "bg-muted-foreground",
  "needs-you": "bg-needs-you",
  bad: "bg-bad",
} as const;

interface MeterProps {
  /** Current amount, between 0 and `max`. Out-of-range values are clamped. */
  value: number;
  max?: number;
  /** Names the measurement for assistive tech ("Context used"). */
  label: string;
  /** Print the rounded percentage after the track. */
  showPercentage?: boolean;
  /** The fill's ink: neutral by default; `needs-you` or `bad` only when the
   *  amount itself is the thing to act on (a context window nearly full). */
  tone?: keyof typeof TONE;
  className?: string;
  /** Classes for the track (width, mostly). */
  trackClassName?: string;
}

/**
 * A thin meter: a 4px track in the stronger line with a secondary-ink fill
 * and, when asked for, a small percentage. For quantities (context used, a
 * usage window), never for status.
 */
export function Meter({
  value,
  max = 100,
  label,
  showPercentage = false,
  tone = "default",
  className,
  trackClassName,
}: MeterProps) {
  const safeMax = max > 0 ? max : 1;
  const clamped = Math.min(safeMax, Math.max(0, Number.isFinite(value) ? value : 0));
  const percent = Math.round((clamped / safeMax) * 100);
  return (
    <span data-slot="meter" className={cn("inline-flex min-w-0 items-center gap-2", className)}>
      <span
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={safeMax}
        aria-valuenow={clamped}
        aria-valuetext={`${percent}%`}
        className={cn("relative h-1 w-16 shrink-0 overflow-hidden rounded-full bg-line-strong", trackClassName)}
      >
        <span
          data-slot="meter-fill"
          className={cn("absolute inset-y-0 left-0 rounded-full transition-[width] duration-150", TONE[tone])}
          style={{ width: `${(clamped / safeMax) * 100}%` }}
        />
      </span>
      {showPercentage ? (
        <span className="text-caption tabular-nums text-subtle-foreground">{percent}%</span>
      ) : null}
    </span>
  );
}
