import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export function CountBadge({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      className={cn(
        "pointer-events-none absolute -right-1 -top-1 h-[15px] min-w-[15px] rounded-full px-1",
        "text-center text-micro font-semibold leading-[15px] tabular-nums text-foreground",
        "bg-[color-mix(in_oklch,var(--foreground)_12%,var(--sidebar))] ring-2 ring-sidebar",
        className,
      )}
      {...props}
    />
  );
}
