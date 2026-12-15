import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { btnCard, btnCardStrong, btnEmberSolid, spinnerRing, tzBody } from "./review-ui";

export const DRIFT_PRIORITY = [
  "merged",
  "closed",
  "submit-failed",
  "force-pushed",
  "conflict",
  "remote-ahead-dirty",
  "remote-ahead-clean",
  "stale-data",
] as const;

export type DriftKind = (typeof DRIFT_PRIORITY)[number];

export type DriftTone = "violet" | "warn" | "sky" | "fail" | "muted";

export interface DriftAction {
  label: string;
  onClick: () => void;
  emphasis?: "card" | "strong" | "primary";
  busy?: boolean;
  busyLabel?: string;
  disabled?: boolean;
}

export interface DriftNotice {
  kind: DriftKind;
  tone: DriftTone;
  message: ReactNode;
  actions: DriftAction[];
}

const TONE_SYMBOL: Record<DriftTone, "needs-you" | "monitoring" | "failed" | "idle"> = {
  violet: "monitoring",
  warn: "needs-you",
  sky: "monitoring",
  fail: "failed",
  muted: "idle",
};

export function mostSevere(notices: DriftNotice[]): DriftNotice | null {
  for (const kind of DRIFT_PRIORITY) {
    const found = notices.find((n) => n.kind === kind);
    if (found) return found;
  }
  return null;
}

export function ReviewDriftNotice({ notice }: { notice: DriftNotice }) {
  const anyBusy = notice.actions.some((action) => action.busy);
  return (
    <div
      role="status"
      data-testid="drift-notice"
      data-drift-kind={notice.kind}
      className="mx-2.5 mb-2 flex flex-col gap-2 rounded-lg bg-popover py-2.5 pr-2.5 pl-3"
    >
      <div className="flex items-start gap-2">
        <span className="flex h-5 shrink-0 items-center">
          <StatusSymbol status={TONE_SYMBOL[notice.tone]} labelled={false} />
        </span>
        <span className={cn("min-w-0 flex-1 leading-5 text-foreground", tzBody)}>
          {notice.message}
        </span>
      </div>
      {notice.actions.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pl-6">
          {notice.actions.map((action) => (
            <button
              key={action.label}
              type="button"
              onClick={action.onClick}
              disabled={anyBusy || action.disabled}
              aria-busy={action.busy || undefined}
              className={
                action.emphasis === "primary"
                  ? btnEmberSolid
                  : action.emphasis === "strong"
                    ? btnCardStrong
                    : btnCard
              }
            >
              {action.busy ? (
                <>
                  <span aria-hidden className={spinnerRing} />
                  {action.busyLabel ?? action.label}
                </>
              ) : (
                action.label
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
