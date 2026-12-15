import * as React from "react"
import { HoverCard as HoverCardPrimitive } from "radix-ui"

import { POP_MOTION } from "@/lib/motion"
import { cn } from "@/lib/utils"

function HoverCard({
  ...props
}: React.ComponentProps<typeof HoverCardPrimitive.Root>) {
  return <HoverCardPrimitive.Root data-slot="hover-card" {...props} />
}

function HoverCardTrigger({
  ...props
}: React.ComponentProps<typeof HoverCardPrimitive.Trigger>) {
  return <HoverCardPrimitive.Trigger data-slot="hover-card-trigger" {...props} />
}

const ENTRANCE_CLASS = {
  default: POP_MOTION,
  subtle:
    "data-[state=open]:animate-in data-[state=closed]:animate-out fade-in-0 fade-out-0 zoom-in-99 zoom-out-99 duration-150 ease-drawer data-[state=closed]:duration-100 data-[state=closed]:ease-out",
} as const

function HoverCardContent({
  className,
  align = "center",
  sideOffset = 4,
  collisionPadding = 8,
  entrance = "default",
  ...props
}: React.ComponentProps<typeof HoverCardPrimitive.Content> & {
  entrance?: keyof typeof ENTRANCE_CLASS
}) {
  return (
    <HoverCardPrimitive.Portal>
      <HoverCardPrimitive.Content
        data-slot="hover-card-content"
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          "z-50 w-64 origin-(--radix-hover-card-content-transform-origin) rounded-lg bg-popover p-3 text-popover-foreground shadow-float outline-hidden",
          ENTRANCE_CLASS[entrance],
          "data-instant:animation-duration-0",
          className
        )}
        {...props}
      />
    </HoverCardPrimitive.Portal>
  )
}

export { HoverCard, HoverCardTrigger, HoverCardContent }
