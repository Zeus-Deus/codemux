import * as React from "react"

import { cn } from "@/lib/utils"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full rounded-md border border-line-strong bg-popover px-2.5 py-2 text-body-lg leading-5 text-foreground transition-[color,background-color,border-color,box-shadow] duration-100 outline-none placeholder:text-subtle-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24 focus-visible:ring-inset disabled:cursor-not-allowed disabled:bg-transparent disabled:text-subtle-foreground aria-invalid:border-bad focus-visible:aria-invalid:ring-bad/20 md:text-body-sm",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
