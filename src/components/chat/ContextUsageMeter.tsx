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

const WARN_PERCENT = 90;

export function contextNearlyFull(
  usage: ContextUsageSnapshot | null | undefined,
  seedMaxTokens: number | null = null,
): boolean {
  if (!usage) return false;
  const { usedPercentage } = deriveContextUsageDisplay(usage, seedMaxTokens);
  return usedPercentage !== null && usedPercentage > WARN_PERCENT;
}

export function contextReadoutText(
  usage: ContextUsageSnapshot | null | undefined,
  seedMaxTokens: number | null,
  mobile: boolean,
): string | null {
  if (!usage) return null;
  const { usedTokens, usedPercentage } = deriveContextUsageDisplay(usage, seedMaxTokens);
  const percentText = formatContextPercentage(usedPercentage);
  if (usedPercentage !== null && usedPercentage > WARN_PERCENT) {
    return `Context ${percentText} full`;
  }
  if (!mobile) return null;
  return percentText !== null
    ? `Context ${percentText}`
    : `${formatContextTokens(usedTokens)} tokens`;
}

interface Props {
  usage: ContextUsageSnapshot | null;
  seedMaxTokens?: number | null;
  providerLabel?: string | null;
}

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
          {warning && <TriangleAlert className="size-3.5" aria-hidden />}
          <span className="whitespace-nowrap tabular-nums">{triggerText}</span>
        </button>
      </PopoverTrigger>

      <PopoverContent side="top" align="end" className="w-64 p-3">
        <div className="flex items-baseline justify-between gap-2">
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
