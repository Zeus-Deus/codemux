"use client"

import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Toggle as TogglePrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

/**
 * shadcn Toggle (radix-nova), ported to the token contract: type on the rem
 * scale, a 2px focus ring, the 100/150/250 duration ladder and surface
 * tokens. This is also the segmented choice: plain labels, and the pressed
 * one takes the soft selected fill plus weight 600, so it reads in any
 * palette and not by colour alone. Radix exposes it as
 * `aria-pressed` (`aria-checked` inside a single-select group) and
 * `data-state=on`; the style keys off all three because a wrapping
 * `asChild` trigger (a Tooltip, say) can overwrite `data-state`.
 */
const toggleVariants = cva(
  "group/toggle inline-flex items-center justify-center gap-1 rounded-control text-body-sm font-medium whitespace-nowrap text-muted-foreground transition-[color,background-color,box-shadow] duration-150 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:text-subtle-foreground aria-invalid:ring-2 aria-invalid:ring-bad/40 aria-pressed:bg-sel aria-pressed:font-semibold aria-pressed:text-foreground aria-checked:bg-sel aria-checked:font-semibold aria-checked:text-foreground data-[state=on]:bg-sel data-[state=on]:font-semibold data-[state=on]:text-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
  {
    variants: {
      variant: {
        default: "bg-transparent",
        outline: "border border-line-strong bg-transparent hover:bg-sel",
      },
      size: {
        default:
          "h-8 min-w-8 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        sm: "h-6.5 min-w-6.5 px-2 text-label has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-9 min-w-9 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Toggle({
  className,
  variant = "default",
  size = "default",
  ...props
}: React.ComponentProps<typeof TogglePrimitive.Root> &
  VariantProps<typeof toggleVariants>) {
  return (
    <TogglePrimitive.Root
      data-slot="toggle"
      className={cn(toggleVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Toggle, toggleVariants }
