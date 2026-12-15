import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

const emptyVariants = cva(
  "flex flex-col gap-1.5 px-3 py-8 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150",
  {
    variants: {
      align: {
        center: "items-center text-center",
        start: "items-start text-left",
      },
    },
    defaultVariants: {
      align: "center",
    },
  },
)

function Empty({
  className,
  align,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof emptyVariants>) {
  return (
    <div
      data-slot="empty"
      className={cn(emptyVariants({ align }), className)}
      {...props}
    />
  )
}

function EmptyTitle({ className, ...props }: React.ComponentProps<"p">) {
  return (
    <p
      data-slot="empty-title"
      className={cn("text-body font-semibold text-foreground", className)}
      {...props}
    />
  )
}

function EmptyDescription({ className, ...props }: React.ComponentProps<"p">) {
  return (
    <p
      data-slot="empty-description"
      className={cn(
        "max-w-[420px] text-body-sm leading-relaxed text-muted-foreground",
        className,
      )}
      {...props}
    />
  )
}

function EmptyActions({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="empty-actions"
      className={cn("mt-2 flex flex-wrap items-center gap-2", className)}
      {...props}
    />
  )
}

export { Empty, EmptyTitle, EmptyDescription, EmptyActions }
