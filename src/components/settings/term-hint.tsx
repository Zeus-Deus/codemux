import type { ReactNode } from "react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { cn } from "@/lib/utils";

/** Tap for an explanation on a phone, hover or focus with a keyboard on desktop. */
export function TermHint({
  children,
  hint,
  className,
}: {
  children: ReactNode;
  hint: ReactNode;
  className?: string;
}) {
  const mobile = useMobileLayout();
  const trigger = (
    <button
      type="button"
      className={cn(
        "cursor-help rounded-sm underline decoration-muted-foreground/60 decoration-dotted underline-offset-[3px] focus-visible:ring-2 focus-visible:ring-focus-ring",
        className,
      )}
    >
      {children}
    </button>
  );
  if (mobile) {
    return (
      <Popover>
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        <PopoverContent aria-label="Explanation" side="top" className="text-body-sm leading-relaxed">
          {hint}
        </PopoverContent>
      </Popover>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent side="top" className="max-w-xs text-left">
        {hint}
      </TooltipContent>
    </Tooltip>
  );
}
