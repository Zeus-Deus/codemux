import { cn } from "@/lib/utils"
import { Loader2Icon } from "lucide-react"

export const SPINNER_DELAY_MS = 250

function Spinner({
  className,
  label = "Loading",
  immediate = false,
  ...props
}: React.ComponentProps<"svg"> & { label?: string; immediate?: boolean }) {
  return (
    <Loader2Icon
      data-slot="spinner"
      data-delayed={immediate ? undefined : ""}
      role="status"
      aria-label={label}
      className={cn("size-4 shrink-0 animate-spin", className)}
      {...props}
    />
  )
}

export { Spinner }
