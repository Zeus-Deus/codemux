/**
 * Web-remote connection indicator.
 *
 * Renders ONLY on the web-remote client (`isRemoteClient()`), driven by
 * `useRemoteConnectionStore` (the bootstrap writes it from the transport's
 * status callbacks). Two surfaces, deliberately split by loudness:
 *
 *   - `RemoteConnectionChip` — the steady `connected` state. A compact,
 *     non-overlapping chip that lives inside the title bar's right cluster
 *     (the slot the hidden native window controls free up on the web
 *     client). Quiet: a small sky dot + "Remote", host in the tooltip
 *     (and inline at wide widths). Truncates rather than colliding.
 *
 *   - `RemoteConnectionBanner` — the degraded `reconnecting` / `offline`
 *     states. A centered overlay in desktop browsers and an inline status
 *     below the app bar on phones, where space for an overlay is scarce.
 *
 * Desktop never runs the bootstrap, so the store stays `null` and both
 * return `null` — byte-identical to the pre-remote desktop chrome. This
 * replaces the old plain-DOM floating pill anchored bottom-left, which
 * overlapped the sidebar footer, the setup-scripts hint, and the bell.
 */
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { useRemoteConnectionStore } from "@/remote/remote-connection-store";
import { isRemoteClient } from "./is-remote-client";

/**
 * Steady connected chip for the title bar's right cluster.
 *
 * `compact` matches the GUI-chrome (h-10) bar's 28px chip shape; the
 * default matches the legacy (h-9) bar's 24px chips.
 */
export function RemoteConnectionChip({ compact = false }: { compact?: boolean }) {
  const status = useRemoteConnectionStore((s) => s.status);
  const host = useRemoteConnectionStore((s) => s.host);

  if (!isRemoteClient() || status !== "connected") return null;

  const tooltip = host ? `Remote — connected to ${host}` : "Remote — connected";

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          data-testid="remote-connection-chip"
          role="status"
          aria-live="off"
          aria-label={tooltip}
          className={cn(
            "flex min-w-0 shrink items-center gap-1.5 border border-status-remote/30 bg-status-remote/10 font-medium text-status-remote",
            compact ? "h-7 rounded-md px-2 text-label" : "h-6 rounded-md px-2 text-label",
          )}
        >
          <span
            className="size-1.5 shrink-0 rounded-full bg-status-remote"
            aria-hidden
          />
          <span className="shrink-0">Remote</span>
          {host && (
            <span className="hidden max-w-[180px] truncate text-status-remote lg:inline">
              · {host}
            </span>
          )}
        </div>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {tooltip}
      </TooltipContent>
    </Tooltip>
  );
}

/** Only the current layout announces status changes to screen readers. */
export function RemoteConnectionBanner({ inline = false }: { inline?: boolean }) {
  const mobile = useMobileLayout();
  const status = useRemoteConnectionStore((s) => s.status);
  const host = useRemoteConnectionStore((s) => s.host);
  const offlineMessage = useRemoteConnectionStore((s) => s.offlineMessage);

  if (!isRemoteClient() || mobile !== inline || (status !== "reconnecting" && status !== "offline")) {
    return null;
  }

  const offline = status === "offline";
  const text = offline
    ? offlineMessage ?? "Remote access revoked"
    : host && !inline
      ? `Reconnecting to ${host}…`
      : "Reconnecting…";

  return (
    <div
      data-testid="remote-connection-banner"
      data-state={status}
      role="status"
      aria-live="polite"
      className={cn(
        "flex items-center gap-2 text-body-sm font-medium",
        inline
          ? "mobile-connection-status shrink-0 justify-center border-b bg-muted/50"
          : "pointer-events-none fixed left-1/2 top-12 z-[2147483000] max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-lg bg-popover px-3.5 py-2 shadow-float",
        offline ? "text-bad" : "text-foreground",
      )}
    >
      <StatusSymbol status={offline ? "failed" : "working"} labelled={false} />
      <span className={inline ? undefined : "truncate"}>{text}</span>
    </div>
  );
}
