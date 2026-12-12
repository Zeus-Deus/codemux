import * as React from "react"
import { Popover as PopoverPrimitive } from "radix-ui"

import { POP_MOTION } from "@/lib/motion"
import { cn } from "@/lib/utils"

function Popover({
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Root>) {
  return <PopoverPrimitive.Root data-slot="popover" {...props} />
}

function PopoverTrigger({
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Trigger>) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />
}

function PopoverAnchor({
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Anchor>) {
  return <PopoverPrimitive.Anchor data-slot="popover-anchor" {...props} />
}

function PopoverContent({
  className,
  align = "center",
  sideOffset = 4,
  // Popups never sit flush with the window edge; callers may still override.
  collisionPadding = 8,
  portal = true,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Content> & { portal?: boolean }) {
  const content = (
    <PopoverPrimitive.Content
      data-slot="popover-content"
      align={align}
      sideOffset={sideOffset}
      collisionPadding={collisionPadding}
      className={cn(
        "z-50 w-72 origin-(--radix-popover-content-transform-origin) rounded-lg bg-popover p-4 text-popover-foreground shadow-float outline-hidden",
        POP_MOTION,
        className
      )}
      {...props}
    />
  )

  if (!portal) return content
  return (
    <>
      {/* Touch tap-through guard, shown only by mobile.css on coarse
          pointers. Radix dismisses a non-modal popover on the outside tap's
          click, after the control under the finger has already taken it;
          this layer takes the tap instead. Its own portal, since the
          content's portal (asChild) holds one child, and a sibling there
          would also cut the content's exit animation short. */}
      <PopoverPrimitive.Portal>
        <div
          aria-hidden
          data-slot="popover-backdrop"
          className="fixed inset-0 z-50 hidden"
        />
      </PopoverPrimitive.Portal>
      <PopoverPrimitive.Portal>{content}</PopoverPrimitive.Portal>
    </>
  )
}

export { Popover, PopoverTrigger, PopoverAnchor, PopoverContent }
