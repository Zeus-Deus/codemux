import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { btnCard, btnCardStrong, btnEmberSolid, spinnerRing, tzBody } from "./review-ui";

/**
 * Severity order. Exactly one notice shows at a time, and it is always
 * the most severe one that applies — a merged PR does not also need to
 * tell you the remote moved.
 *
 * `submit-failed` sits directly under the two terminal states, above
 * everything describing the world moving. It is the only notice about
 * something *you* just did that didn't work, and its Retry button is the
 * only way back to the review you wrote. Ranked below `force-pushed`, as
 * it originally was, a single force-push permanently hid it: the notice
 * outranked the failure for the rest of the session, and Retry became
 * unreachable with the text still sitting in the draft.
 */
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
  /** `strong` is emphasized-neutral; `primary` is ember-solid (Retry). */
  emphasis?: "card" | "strong" | "primary";
  /** In flight: the button shows progress and refuses a second click. */
  busy?: boolean;
  /** What the button says while busy ("Pulling"); defaults to the label. */
  busyLabel?: string;
  /** Other work is in flight and would drop this click, so don't look live. */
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
  // A remote that moved under you is nearly always another device or an
  // agent pushing: something to watch rather than act on.
  sky: "monitoring",
  fail: "failed",
  muted: "idle",
};

/** Pick the most severe notice from everything that currently applies. */
export function mostSevere(notices: DriftNotice[]): DriftNotice | null {
  for (const kind of DRIFT_PRIORITY) {
    const found = notices.find((n) => n.kind === kind);
    if (found) return found;
  }
  return null;
}

/**
 * The single notice slot, directly above the action bar.
 *
 * It never covers content, never takes focus, and never rearranges what
 * is below it — it occupies its own row and pushes nothing around,
 * because the whole point is that you can keep reading while the world
 * changes underneath you.
 */
export function ReviewDriftNotice({ notice }: { notice: DriftNotice }) {
  const anyBusy = notice.actions.some((action) => action.busy);
  return (
    <div
      role="status"
      data-testid="drift-notice"
      data-drift-kind={notice.kind}
      // The message keeps its own line and the actions sit under it. At
      // panel width three actions can take the whole row, and a message
      // squeezed beside them is the one thing this notice may never do —
      // the reason a control is blocked has to stay readable in words
      // (binding rule 5).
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
