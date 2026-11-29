import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

interface Props {
  label: string;
  /** Inline count badge next to the label on the left (e.g. "Checks 4"). */
  count?: number | string;
  /** Right-side header slot (e.g. "4/4 checks passing"). */
  rightSlot?: React.ReactNode;
  defaultOpen?: boolean;
  children: React.ReactNode;
}

export function CollapsibleSection({
  label,
  count,
  rightSlot,
  defaultOpen = true,
  children,
}: Props) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className="flex flex-col gap-1">
      <button
        type="button"
        aria-expanded={open}
        className="-mx-2 flex h-7 items-center justify-between gap-2 rounded-sm px-2 text-left transition-colors duration-100 hover:bg-sel"
        onClick={() => setOpen(!open)}
      >
        <span className="flex min-w-0 items-center gap-1.5 text-caption font-medium text-subtle-foreground">
          <span className="truncate">{label}</span>
          {count !== undefined && <span className="tabular-nums">{count}</span>}
          <ChevronRight
            aria-hidden
            className={cn(
              "size-3 shrink-0 transition-transform duration-150",
              open && "rotate-90",
            )}
          />
        </span>
        {rightSlot && <span className="shrink-0">{rightSlot}</span>}
      </button>
      {open && children}
    </div>
  );
}
