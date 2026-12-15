import { Kbd } from "@/components/ui/kbd"
import * as React from "react"
import { Tooltip as TooltipPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"
import { useShortcutLabel } from "@/components/ui/menu-chrome"

function TooltipProvider({
  delayDuration = 300,
  skipDelayDuration = 300,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      skipDelayDuration={skipDelayDuration}
      {...props}
    />
  )
}

function Tooltip({
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />
}

let navigating = false
if (typeof document !== "undefined") {
  document.addEventListener("keydown", (event) => {
    navigating = event.key === "Tab" || event.key.startsWith("Arrow")
  }, true)
  document.addEventListener("pointerdown", () => {
    navigating = false
  }, true)
}

function TooltipTrigger({
  onFocus,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return (
    <TooltipPrimitive.Trigger
      data-slot="tooltip-trigger"
      // Only focus the user moved there by navigating opens a tooltip. A popup
      // that focuses its first item as it opens (from a click, Enter or a
      // shortcut) would otherwise pop a label over the content just opened,
      // and the first Esc would only dismiss that label; focus handed back by
      // a closing menu, popover or dialog isn't the user arriving either.
      // Radix skips its handler once default is prevented.
      onFocus={(event) => {
        onFocus?.(event)
        const target = event.currentTarget
        if (target.ownerDocument.activeElement !== target) return
        if (!navigating || !target.matches(":focus-visible")) {
          event.preventDefault()
        }
      }}
      {...props}
    />
  )
}

function TooltipShortcut({ actionId }: { actionId: string }) {
  const keys = useShortcutLabel(actionId)
  if (!keys) return null
  return (
    <Kbd>{keys}</Kbd>
  )
}

function TooltipContent({
  className,
  sideOffset = 4,
  collisionPadding = 8,
  shortcut,
  hint,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content> & {
  shortcut?: string
  hint?: React.ReactNode
}) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          "z-50 inline-flex w-fit max-w-xs items-center gap-2 rounded-md bg-popover px-2 py-1 text-label text-popover-foreground shadow-float **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50",
          "origin-(--radix-tooltip-content-transform-origin) duration-100 ease-drawer motion-safe:data-[state=delayed-open]:animate-in motion-safe:data-[state=delayed-open]:fade-in-0 motion-safe:data-[state=delayed-open]:zoom-in-97",
          className
        )}
        {...props}
      >
        {hint ? (
          <span className="flex flex-col gap-0.5">
            <span>{children}</span>
            <span className="text-caption text-subtle-foreground">{hint}</span>
          </span>
        ) : (
          children
        )}
        {shortcut && <TooltipShortcut actionId={shortcut} />}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}

function ShortcutTooltip({
  label,
  shortcut,
  children,
}: {
  label: React.ReactNode
  shortcut: string
  children: React.ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="bottom" shortcut={shortcut}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

export { ShortcutTooltip, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger }
