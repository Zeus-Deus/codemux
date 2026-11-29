import { ArrowLeft, CornerLeftUp } from "lucide-react";
import { cn } from "@/lib/utils";

/** Where the hint sits relative to its picker trigger: after the project
 *  in the headline ("below" its chevron in the older layout), or beside the
 *  "Home" button under it ("side"). */
export type ProjectPickerHintPlacement = "below" | "side";

/**
 * A quiet pointer at the new-chat project picker — an arrow and "change
 * project" — so a first-time user learns the project in the headline is a
 * control. Decorative (aria-hidden); the trigger itself carries the
 * accessible name. The landing hides it once the picker has been opened.
 */
export function ProjectPickerHint({
  placement,
}: {
  placement: ProjectPickerHintPlacement;
}) {
  const Arrow = placement === "below" ? CornerLeftUp : ArrowLeft;
  return (
    <span
      aria-hidden
      data-testid="project-picker-hint"
      data-placement={placement}
      className={cn(
        // Only where the pane has room beside the headline.
        "pointer-events-none hidden items-center gap-1.5 text-label font-normal tracking-normal text-subtle-foreground @[34rem]:inline-flex",
        "animate-in fade-in duration-250 delay-300 fill-mode-backwards motion-reduce:animate-none",
      )}
    >
      <Arrow className="size-3.5" />
      change project
    </span>
  );
}
