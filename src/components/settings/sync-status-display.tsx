import { AlertCircle, Check, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";

import { useSkillsSyncStatus } from "@/hooks/use-skills-sync-status";
import { useTickEvery } from "@/hooks/use-tick-every";
import { relativeTime } from "@/lib/relative-time";
import { useAuthStore } from "@/stores/auth-store";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

export type SyncStateKind = "idle" | "syncing" | "error";

export function SyncStateIcon({ state }: { state: SyncStateKind }) {
  switch (state) {
    case "idle":
      return (
        <Check
          className="size-3.5 shrink-0 text-ok"
          aria-label="Sync ready"
        />
      );
    case "syncing":
      return (
        <Spinner className="size-3.5 text-foreground" label="Syncing" />
      );
    case "error":
      return (
        <AlertCircle
          className="size-3.5 shrink-0 text-bad"
          aria-label="Sync error"
        />
      );
  }
}

function stateLabel(state: SyncStateKind): string {
  switch (state) {
    case "idle":
      return "Sync ready";
    case "syncing":
      return "Syncing…";
    case "error":
      return "Sync error";
  }
}

export function SyncStatusDisplay() {
  const { status, syncNow, isSyncing } = useSkillsSyncStatus();
  const sessionStatus = useAuthStore((s) => s.sessionStatus);
  useTickEvery(30_000);

  const networkError = status?.state === "error" &&
    status.lastError?.startsWith("network:");
  const offline = networkError ||
    (sessionStatus === "offline" && status?.state !== "error");

  if (offline) {
    return (
      <p role="status" className="text-label text-muted-foreground">
        Offline — using your cached settings. Changes will sync when the
        connection returns.
      </p>
    );
  }

  if (!status) {
    return <SyncStatusSkeleton />;
  }

  const buttonLabel = status.state === "error" ? "Retry" : "Sync now";

  return (
    <div className="space-y-2">
      <div className="flex min-h-7 items-center gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-body-sm">
          <SyncStateIcon state={status.state} />
          <span
            className={cn(
              "shrink-0 font-medium",
              status.state === "idle" ? "text-ok" : status.state === "error" ? "text-bad" : "text-foreground",
            )}
          >
            {stateLabel(status.state)}
          </span>
          {status.lastSyncAt && (
            <span className="truncate text-subtle-foreground">
              Last synced {relativeTime(status.lastSyncAt)}
            </span>
          )}
          {status.state === "syncing" && status.startedAt && (
            <span className="truncate text-subtle-foreground">
              Started {relativeTime(status.startedAt)}
            </span>
          )}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={syncNow}
          disabled={isSyncing}
        >
          {isSyncing ? (
            <Spinner className="size-3.5" aria-hidden />
          ) : (
            <RefreshCw />
          )}
          {buttonLabel}
        </Button>
      </div>

      {status.state === "error" && status.lastError && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md bg-bad-soft px-3 py-2 text-label text-foreground"
        >
          <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-bad" />
          <span className="break-words">{status.lastError}</span>
        </div>
      )}
    </div>
  );
}

function SyncStatusSkeleton() {
  return (
    <div className="flex min-h-7 items-center gap-3" aria-busy="true" aria-label="Loading sync status">
      <div className="size-3.5 rounded-full bg-sel" />
      <div className="h-3.5 w-48 rounded-sm bg-sel" />
    </div>
  );
}
