import { TriangleAlert } from "lucide-react";

import { Meter } from "@/components/ui/meter";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { cn } from "@/lib/utils";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  deriveContextUsageDisplay,
  formatContextPercentage,
  formatContextTokens,
} from "@/lib/agent-chat/context-usage";
import type { ContextUsageSnapshot } from "@/tauri/events";

/** Percentage past which the composer warns: the point where a turn is
 *  plausibly one long tool result away from hitting the wall. */
const WARN_PERCENT = 90;

/** Whether the context window is full enough for the composer to warn.
 *  An unknown window never warns: we never divide by a guessed size. */
export function contextNearlyFull(
  usage: ContextUsageSnapshot | null | undefined,
  seedMaxTokens: number | null = null,
): boolean {
  if (!usage) return false;
  const { usedPercentage } = deriveContextUsageDisplay(usage, seedMaxTokens);
  return usedPercentage !== null && usedPercentage > WARN_PERCENT;
}

/** The composer's context readout text, or null when it shows none: on the
 *  desktop only the nearly-full warning, on a phone (no details card) a
 *  quiet readout at every level. */
export function contextReadoutText(
  usage: ContextUsageSnapshot | null | undefined,
  seedMaxTokens: number | null,
  mobile: boolean,
): string | null {
  if (!usage) return null;
  const { usedTokens, usedPercentage } = deriveContextUsageDisplay(usage, seedMaxTokens);
  const percentText = formatContextPercentage(usedPercentage);
  if (mobile) return percentText ?? `${formatContextTokens(usedTokens)} tokens`;
  if (usedPercentage !== null && usedPercentage > WARN_PERCENT) {
    return `Context ${percentText} full`;
  }
  return null;
}

interface Props {
  /** Latest snapshot for the thread. `null` renders nothing. */
  usage: ContextUsageSnapshot | null;
  /** Capability-registry window size, used only until the provider
   *  reports its own. */
  seedMaxTokens?: number | null;
  /** Display name of the agent for the auto-compaction note. Falls
   *  back to a generic phrase when the provider is unknown. */
  providerLabel?: string | null;
}

/**
 * The composer's nearly-full context warning. The context meter itself
 * lives in the workspace details card; the composer only speaks up once
 * the window is past {@link WARN_PERCENT}, as a quiet "Context 94% full"
 * that opens the exact numbers.
 *
 * The phone layout has no details card, so there the composer keeps a quiet
 * readout at every level: the percentage, or the bare token count when the
 * provider reports no window size.
 */
export function ContextUsageMeter({
  usage,
  seedMaxTokens = null,
  providerLabel = null,
}: Props) {
  const {
    usedTokens,
    maxTokens,
    usedPercentage,
    totalProcessedTokens,
    compactsAutomatically,
  } = deriveContextUsageDisplay(usage, seedMaxTokens);

  const mobile = useMobileLayout();
  const warning = usedPercentage !== null && usedPercentage > WARN_PERCENT;
  const triggerText = contextReadoutText(usage, seedMaxTokens, mobile);
  if (triggerText === null) return null;

  const percentText = formatContextPercentage(usedPercentage);
  const usedText = formatContextTokens(usedTokens);
  const maxText = maxTokens !== null ? formatContextTokens(maxTokens) : null;
  const readout =
    percentText !== null && maxText !== null
      ? `${percentText} · ${usedText}/${maxText}`
      : usedText;
  const label =
    percentText !== null
      ? `Context window ${percentText} used`
      : `Context window ${usedText} tokens used`;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="context-usage-trigger"
          aria-label={label}
          className={cn(
            "inline-flex h-6.5 shrink-0 items-center gap-1.5 rounded-sm px-1.5 text-label transition-[background-color] duration-100",
            warning
              ? "font-medium text-bad hover:bg-bad-soft data-[state=open]:bg-bad-soft"
              : "text-subtle-foreground hover:bg-sel data-[state=open]:bg-sel",
          )}
        >
          {warning ? <TriangleAlert className="size-3.5" aria-hidden /> : mobile && usedPercentage !== null ? (
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="8" cy="8" r="6" opacity="0.3" />
              <circle cx="8" cy="8" r="6" pathLength="100" strokeDasharray={`${usedPercentage} 100`} transform="rotate(-90 8 8)" />
            </svg>
          ) : null}
          <span className="whitespace-nowrap tabular-nums">{triggerText}</span>
        </button>
      </PopoverTrigger>

      <PopoverContent side="top" align="end" className="w-64 p-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-label font-medium text-muted-foreground">
            Context window
          </span>
          <span
            className="text-label tabular-nums text-foreground"
            data-testid="context-usage-readout"
          >
            {readout}
          </span>
        </div>

        {usedPercentage !== null && (
          <Meter
            className="mt-2 flex"
            trackClassName="w-full flex-1"
            value={usedPercentage}
            max={100}
            tone={warning ? "bad" : "default"}
            label="Context window used"
          />
        )}

        {totalProcessedTokens !== null && (
          <div
            className="mt-2.5 flex items-baseline justify-between gap-2"
            data-testid="context-usage-total-processed"
          >
            <span className="text-label text-muted-foreground">
              Total processed
            </span>
            <span className="text-label tabular-nums text-foreground">
              {formatContextTokens(totalProcessedTokens)}
            </span>
          </div>
        )}

        {compactsAutomatically && (
          <p className="mt-2.5 text-label leading-snug text-muted-foreground">
            {providerLabel ?? "The agent"} automatically compacts its context
            when needed.
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}
