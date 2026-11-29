import { X } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { cn } from "@/lib/utils";
import { useUIStore } from "@/stores/ui-store";
import type { PendingWorkspace } from "@/tauri/types";

/** Optimistic sidebar row for a workspace that is still being created, or
 *  that failed. A failed row that carries the dialog's draft stays put
 *  until the user retries from the reopened dialog or dismisses it. */
export function PendingWorkspaceRow({
  pending,
  className,
}: {
  pending: PendingWorkspace;
  className?: string;
}) {
  const reopenPendingWorkspace = useUIStore((s) => s.reopenPendingWorkspace);
  const removePendingWorkspace = useUIStore((s) => s.removePendingWorkspace);
  const failed = pending.status === "failed";
  const label = failed ? pending.errorMessage || "Failed" : pending.name;
  const icon = failed ? (
    <StatusSymbol status="failed" />
  ) : (
    <Spinner className="size-3.5 shrink-0 text-muted-foreground" />
  );

  if (!failed || !pending.draft) {
    return (
      <div
        className={cn(
          "flex h-8 items-center gap-2 px-2 text-body-sm",
          className,
        )}
      >
        {icon}
        <span className={cn("truncate", failed ? "text-bad" : "text-muted-foreground")}>
          {label}
        </span>
      </div>
    );
  }

  return (
    <div
      data-pending-failed
      className={cn(
        "group/pending flex h-8 items-center gap-2 rounded-control px-2 text-body-sm transition-colors duration-150 hover:bg-sel",
        className,
      )}
    >
      <button
        type="button"
        onClick={() => reopenPendingWorkspace(pending.id)}
        title={`${label}\nReopen to edit and retry`}
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
      >
        {icon}
        <span className="min-w-0 flex-1 truncate text-bad">
          {label}
        </span>
        <span className="shrink-0 text-label font-medium text-foreground">
          Reopen
        </span>
      </button>
      <button
        type="button"
        aria-label="Dismiss failed workspace"
        onClick={() => removePendingWorkspace(pending.id)}
        className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-subtle-foreground transition-colors duration-100 hover:text-foreground"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}
