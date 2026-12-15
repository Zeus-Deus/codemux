import type { PrStatusState } from "@/components/github/pr-status-icon";
import type { ActivePaneStatus } from "@/tauri/types";

/** The largest delay `setTimeout` can hold. The delay is stored as a signed
 *  32-bit int, so anything past this silently overflows to a negative value and
 *  the timer fires *immediately* — a "Next week" snooze would wake on the spot.
 *  Clamping instead re-arms at the ceiling and the effect schedules the
 *  remainder on its next pass. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Clamp a wake delay into the range `setTimeout` can actually represent.
 *  Negative / non-finite input means the boundary has already passed, which is
 *  a fire-now, not an error. */
export function clampTimerDelay(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.min(ms, MAX_TIMER_DELAY_MS);
}

/** Completion-driven automatic settlement.
 *
 * A merged/closed PR is itself the completion signal, so it settles as soon as
 * no agent is running or blocked — no extra idle timestamp or grace period is
 * required. Inactivity remains a separate fallback for work without a finished
 * PR. A completed `review` status is deliberately settleable: it says the run
 * finished, not that work is still executing.
 *
 * The completion rule requires the PR to belong to the **checked-out branch**
 * (`prOnCurrentBranch`, from `isPrOnCurrentBranch`). A side-branch badge —
 * a PR the workspace opened from a branch it has since left — must never
 * settle the workspace: the checkout it settles is not the checkout the PR
 * merged. Note the guard only removes the PR shortcut; such a workspace still
 * reaches the inactivity fallback below on its own idle schedule.
 *
 * Explicit keep-active pins, snoozes, and already-settled ids are handled by
 * the caller because they are persisted inbox lifecycle state rather than
 * properties of the workspace itself. */
export function shouldAutoSettle(
  prState: PrStatusState | null,
  status: ActivePaneStatus | null,
  lastActivityAt: number | undefined,
  now: number,
  autoSettleDays: number | null,
  prOnCurrentBranch = true,
): boolean {
  if (status === "working" || status === "permission") return false;
  if (prOnCurrentBranch && (prState === "merged" || prState === "closed"))
    return true;
  if (autoSettleDays === null || lastActivityAt === undefined) return false;
  return now - lastActivityAt > autoSettleDays * 86_400_000;
}

/** The instant a workspace was last genuinely worked in, as the idle sweep
 *  should measure it.
 *
 *  The backend stamp wins outright whenever it exists. It is persisted, it
 *  survives updates and reinstalls, and it is derived from real agent
 *  transitions rather than from whenever this window happened to first render.
 *
 *  The client map is only a fallback for workspaces the backend could not date
 *  at all (no commits, no readable checkout). It must never override the
 *  backend, and the reason is a migration one: installs predating
 *  `last_active_at` wrote a synthetic `Date.now()` baseline into the client map
 *  for every workspace they had. Those stamps are indistinguishable from real
 *  activity, so honouring them would make a machine full of month-old work look
 *  brand new for a full idle window after every single update — which is the
 *  exact bug this field exists to kill. Preferring the backend retires that
 *  polluted state without needing a migration pass over it. */
export function effectiveActivityAt(
  backendAt: number | null | undefined,
  clientAt: number | undefined,
): number | undefined {
  return backendAt ?? clientAt;
}

/** Whether a workspace in this state may be deferred.
 *
 *  Same guardrail as Settle, for the same reason: a working agent or one
 *  blocked on a permission prompt can never be put out of sight. Snooze is
 *  worse than settle here — settle at least leaves the row on a shelf the user
 *  is looking at, while a snooze hides it behind a wake time.
 *
 *  A `monitoring` workspace is deliberately *not* guarded. A background watch
 *  loop can run for hours, and "I know, wake me later" is the whole reason a
 *  user would park it — treating it like live work would make the one state
 *  most worth deferring the one state that cannot be. */
export function isSnoozeable(status: ActivePaneStatus | null): boolean {
  return status !== "working" && status !== "permission";
}
