import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Slot } from "radix-ui"

import { cn } from "@/lib/utils"

const badgeVariants = cva(
  "group/badge inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-sm border border-transparent px-1.5 py-0.5 text-label font-medium whitespace-nowrap transition-[color,background-color,border-color,box-shadow] duration-100 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-focus-ring has-data-[icon=inline-end]:pr-1 has-data-[icon=inline-start]:pl-1 aria-invalid:border-bad [&>svg]:pointer-events-none [&>svg]:size-3!",
  {
    variants: {
      variant: {
        // A soft neutral chip; the ink says what matters, not the fill.
        default: "bg-sel text-foreground [a]:hover:text-foreground",
        secondary:
          "bg-sel text-muted-foreground [a]:hover:text-foreground",
        destructive:
          "bg-bad-soft text-bad focus-visible:ring-bad/30",
        // A neutral chip that must read as a chip on any surface: a 1px ring.
        outline:
          "border-line-strong text-muted-foreground [a]:hover:bg-sel [a]:hover:text-foreground",
        ghost:
          "text-muted-foreground hover:bg-sel hover:text-foreground",
        link: "text-foreground underline-offset-4 hover:underline",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

function Badge({
  className,
  variant = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "span"

  return (
    <Comp
      data-slot="badge"
      data-variant={variant}
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  )
}

export { Badge, badgeVariants }
