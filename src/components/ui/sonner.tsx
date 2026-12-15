import { useSyncExternalStore } from "react"
import { Toaster as Sonner, type ToasterProps } from "sonner"
import { useAppTheme } from "@/hooks/use-app-theme"
import { useMobileLayout } from "@/hooks/use-mobile-layout"
import { CircleCheckIcon, InfoIcon, TriangleAlertIcon, OctagonXIcon } from "lucide-react"
import { Spinner } from "@/components/ui/spinner"

function subscribeVisibility(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange)
  return () => document.removeEventListener("visibilitychange", onChange)
}

const Toaster = ({ ...props }: ToasterProps) => {
  const scheme = useAppTheme().theme.scheme
  const mobile = useMobileLayout()
  const hidden = useSyncExternalStore(subscribeVisibility, () => document.hidden, () => false)
  return (
    <Sonner
      theme={scheme}
      className={hidden ? "toaster group cm-toaster-hidden" : "toaster group"}
      position={mobile ? "top-center" : "bottom-right"}
      visibleToasts={mobile ? 2 : undefined}
      icons={{
        success: (
          <CircleCheckIcon className="size-4" />
        ),
        info: (
          <InfoIcon className="size-4" />
        ),
        warning: (
          <TriangleAlertIcon className="size-4" />
        ),
        error: (
          <OctagonXIcon className="size-4" />
        ),
        loading: (
          <Spinner immediate role="presentation" aria-hidden />
        ),
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--normal-bg-hover": "var(--accent)",
          "--normal-border-hover": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      toastOptions={{
        classNames: {
          toast: "cn-toast",
        },
      }}
      {...props}
    />
  )
}

export { Toaster }
