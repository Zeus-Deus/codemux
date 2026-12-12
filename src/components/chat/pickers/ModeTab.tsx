import { useEffect, useState } from "react";
import {
  Bug,
  ListTodo,
  MessageCircleQuestion,
  X,
  type LucideIcon,
} from "lucide-react";

import { askModeDescription, DEBUG_MODE_DESCRIPTION } from "@/lib/agent-chat/mode-compatibility";
import { cn } from "@/lib/utils";
import type { AgentChatProviderKind } from "@/tauri/types";
import { providerLabel } from "../provider-logo";

/** The three concrete modes that render a tab. `default` (Build) shows
 *  nothing. */
export type ActivePillMode = "plan" | "ask" | "debug";

interface ModeConfig {
  label: string;
  /** The tab's fill: the composer box's own raised surface, so the tab
   *  reads as part of the box. */
  bg: string;
  /** Ink for the label. */
  text: string;
  /** The tab's line: the box's own border. */
  border: string;
  icon: LucideIcon;
}

/** One neutral look for every mode: the tab names the mode in words and
 *  with its icon, so no mode needs a colour of its own. */
const MODE_TAB_LOOK = {
  bg: "bg-popover",
  text: "text-foreground",
  border: "border-line-strong",
} as const;

export const MODE_CONFIG: Record<ActivePillMode, ModeConfig> = {
  plan: { label: "Plan", ...MODE_TAB_LOOK, icon: ListTodo },
  ask: { label: "Ask", ...MODE_TAB_LOOK, icon: MessageCircleQuestion },
  debug: { label: "Debug", ...MODE_TAB_LOOK, icon: Bug },
};

/** Past the 150ms slide, so the backstop only ever catches a lost
 *  animationend. */
const EXIT_BACKSTOP_MS = 250;

/**
 * Folder tab on the composer's top edge naming the active mode. Rendered
 * directly above the card (or above whatever is docked on it), with no
 * bottom border so it sits flush on that edge.
 *
 * The leading icon doubles as the leave button: hovering the tab, focusing
 * the button, or any touch screen (no hover) swaps the icon for an ×, so
 * the tab never changes size. It slides up out of the edge when a mode
 * starts and back down when it ends; the last mode is held through the
 * exit so the label doesn't vanish mid-slide.
 */
export function ModeTab({
  mode,
  provider,
  onRemove,
}: {
  /** `null` for Build, which shows no tab. */
  mode: ActivePillMode | null;
  provider: AgentChatProviderKind;
  /** Leaves the mode. The parent restores the session setting for Plan. */
  onRemove: () => void;
}) {
  const [shown, setShown] = useState(mode);
  // Adjusting state during render keeps the tab in step with `mode` in the
  // same commit, while a cleared mode leaves `shown` for the exit slide.
  if (mode !== null && mode !== shown) setShown(mode);
  const leaving = mode === null && shown !== null;
  // Backstop for an exit whose animationend never comes (the pane hidden
  // mid-slide), so an empty band can't hold the space.
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setShown(null), EXIT_BACKSTOP_MS);
    return () => clearTimeout(timer);
  }, [leaving]);
  if (shown === null) return null;

  const config = MODE_CONFIG[shown];
  const Icon = config.icon;
  const description = shown === "ask"
    ? askModeDescription(provider, providerLabel(provider))
    : shown === "debug" ? DEBUG_MODE_DESCRIPTION : undefined;
  return (
    // The clip box is the tab's slot: its bottom edge is the edge the tab
    // slides through. Its height opens and closes with the slide, so the
    // composer below moves with the tab instead of snapping once it's gone.
    <div
      data-testid="composer-mode-tab"
      data-leaving={leaving || undefined}
      aria-hidden={leaving || undefined}
      inert={leaving}
      className={cn(
        // The tab overlaps the box's top line by 1px so the two read as one
        // piece; the slot keeps that pixel so nothing shifts as it opens.
        "relative z-[2] -mb-px flex items-end overflow-hidden pl-2.5 transition-[height] duration-150 ease-out motion-reduce:transition-none",
        leaving ? "h-0" : "h-6.5 starting:h-0",
      )}
    >
      <div
        role="status"
        aria-label={`${config.label} mode active`}
        aria-description={description}
        title={description}
        onAnimationEnd={() => {
          if (leaving) setShown(null);
        }}
        className={cn(
          // Fixed height on the slot's bottom edge, so the closing slot
          // clips the tab instead of squeezing it.
          "group/tab inline-flex h-6.5 shrink-0 items-center gap-1.5 rounded-t-md border border-b-0 px-2.5 text-label font-medium duration-150 ease-out",
          leaving
            ? "animate-out slide-out-to-bottom fill-mode-forwards"
            : "animate-in slide-in-from-bottom",
          // Reduced motion: no slide; the slot closes at once and the
          // backstop unmounts the tab.
          "motion-reduce:animate-none",
          config.bg,
          config.text,
          config.border,
        )}
      >
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Leave ${config.label} mode`}
          className={cn(
            "group/leave relative grid size-3 place-items-center rounded-sm",
            // The phone layout's 44px button floor would stretch the tab;
            // the pseudo-element below gives touch the larger target.
            "in-[[data-mobile]]:min-h-0! in-[[data-mobile]]:min-w-0!",
            // Hit area: the tab's whole leading slot, never the label.
            "after:absolute after:-inset-y-1.5 after:-left-2.5 after:-right-1",
          )}
        >
          <Icon
            aria-hidden
            className={cn(
              "col-start-1 row-start-1 size-3 text-muted-foreground transition-opacity duration-100",
              "group-hover/tab:opacity-0 group-focus-visible/leave:opacity-0",
              "pointer-coarse:opacity-0 [@media(hover:none)]:opacity-0",
            )}
          />
          <X
            aria-hidden
            className={cn(
              "col-start-1 row-start-1 size-3 opacity-0 transition-opacity duration-100",
              "group-hover/tab:opacity-100 group-focus-visible/leave:opacity-100",
              "pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100",
            )}
          />
        </button>
        <span>{config.label}</span>
      </div>
    </div>
  );
}
