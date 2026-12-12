import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { ActivePaneStatus } from "@/tauri/types";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/**
 * The status vocabulary. Every surface that reports what an agent, a check
 * or a run is doing uses these six words, each with its own symbol, so a
 * state reads the same in the sidebar, a tab, a card or a page — and never
 * by colour alone.
 */
export type StatusKind =
  | "needs-you"
  | "working"
  | "monitoring"
  | "done"
  | "idle"
  | "failed";

/** What callers may pass: the vocabulary itself, or a pane status. */
export type StatusIndicatorStatus = StatusKind | ActivePaneStatus;

const PANE_STATUS_KIND: Record<ActivePaneStatus, StatusKind> = {
  permission: "needs-you",
  working: "working",
  monitoring: "monitoring",
  review: "done",
};

/** The vocabulary word for a pane status or a status kind. */
export function statusKind(status: StatusIndicatorStatus): StatusKind {
  return status in PANE_STATUS_KIND
    ? PANE_STATUS_KIND[status as ActivePaneStatus]
    : (status as StatusKind);
}

interface StatusDefinition {
  word: string;
  /** Longer wording for the tooltip of a symbol shown without its word. */
  description: string;
  /** Ink for the symbol and the word. */
  tone: string;
  /** Weight of the word: "needs you" is the one state that is bold. */
  weight: string;
  glyph: ReactNode;
}

export const STATUS_VOCABULARY: Record<StatusKind, StatusDefinition> = {
  "needs-you": {
    word: "Needs you",
    description: "Needs you",
    tone: "text-needs-you",
    weight: "font-semibold",
    glyph: (
      <>
        <circle cx="8" cy="8" r="6" />
        <path d="M8 4.8v3.7M8 11.1v.1" />
      </>
    ),
  },
  working: {
    word: "Working",
    description: "Working",
    tone: "text-foreground",
    weight: "font-medium",
    glyph: (
      <circle
        cx="8"
        cy="8"
        r="6"
        pathLength="100"
        strokeDasharray="75 25"
        transform="rotate(-90 8 8)"
      />
    ),
  },
  monitoring: {
    word: "Monitoring",
    description: "Monitoring in the background",
    tone: "text-muted-foreground",
    weight: "font-medium",
    glyph: (
      <>
        <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" />
        <circle cx="8" cy="8" r="2" />
      </>
    ),
  },
  done: {
    word: "Done",
    description: "Done, ready for review",
    tone: "text-ok",
    weight: "font-medium",
    glyph: <path d="m3 8.5 3.2 3.2L13 4.5" />,
  },
  idle: {
    word: "Idle",
    description: "Idle",
    tone: "text-subtle-foreground",
    weight: "font-medium",
    glyph: <path d="M6 4.5v7M10 4.5v7" />,
  },
  failed: {
    word: "Failed",
    description: "Failed",
    tone: "text-bad",
    weight: "font-medium",
    glyph: <path d="M4 4l8 8M12 4l-8 8" />,
  },
};

/** Hand-drawn glyphs, not lucide icons, so each carries its own weight. */
const SYMBOL_STROKE: Record<StatusKind, string> = {
  "needs-you": "[stroke-width:1.75]",
  working: "[stroke-width:2]",
  monitoring: "[stroke-width:1.5]",
  done: "[stroke-width:2]",
  idle: "[stroke-width:1.75]",
  failed: "[stroke-width:2]",
};

const SYMBOL_SIZE = {
  sm: "size-3",
  default: "size-3.25",
} as const;

interface StatusSymbolProps {
  status: StatusIndicatorStatus;
  size?: keyof typeof SYMBOL_SIZE;
  className?: string;
  /** Name the symbol for assistive tech. Off when a visible word sits beside it. */
  labelled?: boolean;
}

/**
 * Just the symbol, in its tone. Working spins (`cm-status-spin`, which
 * breathes instead under reduced motion); nothing else moves.
 */
export function StatusSymbol({
  status,
  size = "default",
  className,
  labelled = true,
}: StatusSymbolProps) {
  const kind = statusKind(status);
  const definition = STATUS_VOCABULARY[kind];
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      data-slot="status-symbol"
      data-status-kind={kind}
      {...(labelled
        ? { role: "img", "aria-label": definition.word }
        : { "aria-hidden": true })}
      className={cn(
        "shrink-0",
        SYMBOL_STROKE[kind],
        kind === "working" && "cm-status-spin",
        SYMBOL_SIZE[size],
        definition.tone,
        className,
      )}
    >
      {definition.glyph}
    </svg>
  );
}

interface StatusIndicatorProps {
  status: StatusIndicatorStatus;
  className?: string;
  /**
   * When false, renders without the Tooltip wrapper. Used where an ancestor
   * already owns the hover affordance — e.g. the collapsed sidebar rail's
   * project avatars, which open a HoverCard flyout on hover, so a competing
   * tooltip would fight it. A symbol shown with its word never gets one.
   */
  withTooltip?: boolean;
  /** Show the vocabulary word beside the symbol ("symbol + word"). */
  showLabel?: boolean;
  /**
   * Replace the word while keeping the status's symbol and tone, for a
   * state that needs a more specific phrase ("Done · review").
   */
  label?: string;
  size?: keyof typeof SYMBOL_SIZE;
}

/**
 * Status as a symbol, and where the caller asks for it, the word: Needs you,
 * Working, Monitoring, Done, Idle, Failed. Accepts either a vocabulary kind
 * or a pane status (`permission` → Needs you, `review` → Done).
 */
export function StatusIndicator({
  status,
  className,
  withTooltip = true,
  showLabel = false,
  label,
  size = "default",
}: StatusIndicatorProps) {
  const kind = statusKind(status);
  const definition = STATUS_VOCABULARY[kind];
  const word = label ?? definition.word;

  if (showLabel) {
    return (
      <span
        data-status={status}
        data-status-kind={kind}
        className={cn(
          "inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap",
          definition.tone,
          className,
        )}
      >
        <StatusSymbol status={status} size={size} labelled={false} />
        <span className={cn("truncate", definition.weight)}>{word}</span>
      </span>
    );
  }

  const symbol = (
    <span
      data-status={status}
      data-status-kind={kind}
      className={cn("relative inline-flex shrink-0", className)}
    >
      <StatusSymbol status={status} size={size} labelled={!withTooltip} />
    </span>
  );
  if (!withTooltip) return symbol;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          data-status={status}
          data-status-kind={kind}
          role="img"
          aria-label={label ?? definition.description}
          className={cn("relative inline-flex shrink-0", className)}
        >
          <StatusSymbol status={status} size={size} labelled={false} />
        </span>
      </TooltipTrigger>
      <TooltipContent side="right">{label ?? definition.description}</TooltipContent>
    </Tooltip>
  );
}
