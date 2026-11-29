import { TriangleAlert } from "lucide-react";

import { Meter } from "@/components/ui/meter";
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

  if (!usage || usedPercentage === null || usedPercentage <= WARN_PERCENT) {
    return null;
  }

  const percentText = formatContextPercentage(usedPercentage);
  const usedText = formatContextTokens(usedTokens);
  const maxText = maxTokens !== null ? formatContextTokens(maxTokens) : null;
  const readout =
    maxText !== null ? `${percentText} · ${usedText}/${maxText}` : usedText;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="context-usage-trigger"
          aria-label={`Context window ${percentText} used`}
          className="inline-flex h-6.5 shrink-0 items-center gap-1.5 rounded-sm px-1.5 text-label font-medium text-bad transition-[background-color] duration-100 hover:bg-bad-soft data-[state=open]:bg-bad-soft"
        >
          <TriangleAlert className="size-3.5" aria-hidden />
          <span className="whitespace-nowrap">Context {percentText} full</span>
        </button>
      </PopoverTrigger>

      <PopoverContent side="top" align="end" className="w-64 p-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-label font-medium text-muted-foreground">
            Context window
          </span>
          <span
            className="font-mono text-label tabular-nums text-foreground"
            data-testid="context-usage-readout"
          >
            {readout}
          </span>
        </div>

        <Meter
          className="mt-2 flex"
          trackClassName="w-full flex-1"
          value={usedPercentage}
          max={100}
          tone="bad"
          label="Context window used"
        />

        {totalProcessedTokens !== null && (
          <div
            className="mt-2.5 flex items-baseline justify-between gap-2"
            data-testid="context-usage-total-processed"
          >
            <span className="text-label text-muted-foreground">
              Total processed
            </span>
            <span className="font-mono text-label tabular-nums text-foreground">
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
