import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Slot } from "radix-ui"

import { cn } from "@/lib/utils"

const eyebrowVariants = cva(
  "inline-block text-caption font-medium tracking-normal normal-case",
  {
    variants: {
      tone: {
        muted: "text-subtle-foreground",
        strong: "text-muted-foreground",
        accent: "text-accent-ember",
      },
    },
    defaultVariants: {
      tone: "muted",
    },
  },
)

function Eyebrow({
  className,
  tone,
  asChild = false,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof eyebrowVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "span"

  return (
    <Comp
      data-slot="eyebrow"
      className={cn(eyebrowVariants({ tone }), className)}
      {...props}
    />
  )
}

export { Eyebrow, eyebrowVariants }
