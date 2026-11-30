/**
 * The deck's action-button primitive: the icon buttons in a pane's bar
 * (Files' refresh, the doc pane's wrap toggle, the browser's back/forward)
 * and the panel controls in legacy chrome. One size, one hover, one radius:
 * a pane that needs a new control adds it to its `actions` node rather than
 * inventing chrome of its own.
 */
import type { LucideIcon } from "lucide-react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export function PaneActionButton({
  label,
  icon: Icon,
  onClick,
  active = false,
  disabled = false,
  testId,
  size = "pane",
  shortcut,
}: {
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  testId?: string;
  /** Titlebar controls match its 28px sidebar toggle; pane chrome stays dense. */
  size?: "pane" | "titlebar";
  /** `keybind-registry` action id whose binding the tooltip shows. */
  shortcut?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-pressed={active}
          disabled={disabled}
          data-testid={testId}
          onClick={onClick}
          className={cn(
            "flex shrink-0 items-center justify-center",
            size === "titlebar" ? "size-7 rounded-control" : "size-6.5 rounded-sm",
            "transition-colors duration-100",
            "disabled:pointer-events-none disabled:text-subtle-foreground",
            active
              ? "bg-sel text-foreground"
              : "text-muted-foreground hover:bg-sel hover:text-foreground",
          )}
        >
          <Icon className="size-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" shortcut={shortcut}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}
