import * as React from "react"

import { cn } from "@/lib/utils"

/** A 32px field: the same height as a default button and select trigger, so
 *  a field and its action line up. A box goes around what you type into: a
 *  1px stronger line on the raised surface, 8px corner. Focus adds a soft
 *  ring drawn inside the border, which a scrolling or clipped parent can't
 *  cut off. */
function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "h-8 w-full min-w-0 rounded-md border border-line-strong bg-popover px-2.5 py-1 text-body-lg text-foreground transition-[color,background-color,border-color,box-shadow] duration-100 outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-body-sm file:font-medium file:text-foreground placeholder:text-subtle-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24 focus-visible:ring-inset disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-transparent disabled:text-subtle-foreground aria-invalid:border-bad focus-visible:aria-invalid:ring-bad/20 md:text-body-sm",
        className
      )}
      {...props}
    />
  )
}

export { Input }
