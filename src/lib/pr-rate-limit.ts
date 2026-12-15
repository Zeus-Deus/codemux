/**
 * The GitHub budget gate: stop asking when the host has said no.
 *
 * GitHub meters the GraphQL API — the one `gh pr list` spends from — at
 * five thousand points an hour. Every request past that is refused for
 * the rest of the hour, and the refusal is *cheaper for the host than
 * for us*: it arrives fast, it looks exactly like a normal failure, and
 * the ordinary reaction to a failure is to try again. A page that fans
 * out across twenty repositories and retries each one therefore spends
 * its entire recovery window making the wall it just hit taller.
 *
 * So the gate. The first refusal pauses every pull-request query, at
 * once within this frontend — one gate for the page, sidebar badge and
 * toast watcher together, because they all draw from one budget and a
 * gate any of them could route around is not a gate. It then asks the
 * host when the budget refills and waits exactly that long.
 *
 * Three properties this file exists to guarantee:
 *
 * - **Pause first, ask second.** The pause is set to a default the
 *   instant a refusal is seen, before the call that refines it. The
 *   refining call is itself a request, and a gate that opened a window
 *   for one more request per failure would have nothing to say for
 *   itself.
 * - **Nothing on screen goes away.** The gate only stops *fetching*.
 *   The rows already loaded stay loaded, and the strip above them says
 *   what happened and when it will lift — the same "stale and labelled
 *   beats blank" rule the rest of the page is built on.
 * - **It lifts by itself.** A timer fires at the reset, the queries
 *   re-enable, and the page refreshes without the user having done
 *   anything. The backend also holds a cooldown across every client.
 */

import { useEffect, useSyncExternalStore } from "react";

import { githubRateLimit } from "@/tauri/commands";

export const MIN_PAUSE_MS = 60_000;

export const MAX_PAUSE_MS = 60 * 60_000;

export const DEFAULT_PAUSE_MS = 5 * 60_000;

export function isRateLimitError(error: unknown): boolean {
  return /\b(rate limit|ratelimit)\b/i.test(String(error ?? ""));
}

export function prQueryRetry(count: number, error: unknown): boolean {
  return !isRateLimitError(error) && count < 1;
}

export function newestRefusalAt(
  queries: readonly { error: unknown; errorUpdatedAt: number }[],
): number {
  return queries.reduce(
    (newest, query) =>
      isRateLimitError(query.error) ? Math.max(newest, query.errorUpdatedAt) : newest,
    0,
  );
}

export function usePrRefusal(
  path: string,
  providerKind: string | null | undefined,
  queries: readonly { error: unknown; errorUpdatedAt: number }[],
): void {
  const refusedAt = newestRefusalAt(queries);
  const refusal = queries.find((query) =>
    query.errorUpdatedAt === refusedAt && isRateLimitError(query.error),
  )?.error;
  const message = refusal instanceof Error ? refusal.message : String(refusal ?? "");
  useEffect(() => {
    if (refusedAt > 0 && budgetApplies(providerKind)) void noteRateLimited(path, refusedAt, message);
  }, [path, providerKind, refusedAt, message]);
}

/**
 * Whether this repository draws on the budget the gate is holding.
 *
 * The gate is GitHub's API budget. A GitLab root is metered
 * by an entirely different host and must keep polling while GitHub is
 * refusing — one over-budget GitHub account silently freezing the badge,
 * the toasts and the page for a GitLab repository would be a new bug
 * traded for the old one.
 *
 * `null` is GitHub, per the wire's back-compat rule (`resolveProvider`):
 * an unnamed host is the one the app started with, and flattening it to
 * "some other host" here would exempt most repositories from the gate.
 */
export function budgetApplies(providerKind: string | null | undefined): boolean {
  return (providerKind ?? "github") === "github";
}

export function pauseUntil(resetEpochSec: number, now: number): number {
  const raw = resetEpochSec > 0 ? resetEpochSec * 1000 : now + DEFAULT_PAUSE_MS;
  return Math.min(Math.max(raw, now + MIN_PAUSE_MS), now + MAX_PAUSE_MS);
}

let pausedUntil = 0;
let backendDeadlineVersion = 0;
let backendDeadlineUntil = 0;
let lastRefusalAt = 0;
const listeners = new Set<() => void>();

function publish(value: number): void {
  if (value === pausedUntil) return;
  pausedUntil = value;
  for (const listener of listeners) listener();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPausedUntil(): number {
  return pausedUntil;
}

export function clearRateLimitPause(): void {
  backendDeadlineUntil = 0;
  publish(0);
}

export function _resetRateLimitGate(): void {
  lastRefusalAt = 0;
  backendDeadlineVersion = 0;
  backendDeadlineUntil = 0;
  publish(0);
}

/**
 * Record a refusal and work out how long to wait.
 *
 * `path` is the repository whose call was refused. It only gives `gh` a
 * working directory to run in: `gh api rate_limit` reads the budget of
 * whichever host `gh` treats as its default, wherever it is invoked
 * from, and the gate pauses every root `gh` serves. This is one gate
 * for the account `gh` is signed in to, not one per host.
 *
 * `refusedAt` is when the refusal landed — the query's `errorUpdatedAt`
 * rather than the clock now — and is what tells a refusal that is news
 * from one the page has already been paused for. Idempotent on both
 * counts: many roots fail in the same cycle and each will call this,
 * but only the first one pays for the lookup, and a refusal no newer
 * than the last one acted on is not acted on again.
 */
export async function noteRateLimited(
  path: string,
  refusedAt = Date.now(),
  error?: unknown,
): Promise<void> {
  if (refusedAt <= lastRefusalAt) return;
  lastRefusalAt = refusedAt;
  // Our backend names the actual cooldown, including a reserved primary
  // budget or exhausted REST bucket. Remaining GraphQL points do not mean
  // these pauses are secondary limits. No additional lookup is needed.
  const message = error instanceof Error ? error.message : String(error ?? "");
  const deadline = /^GitHub API rate limit: requests to \S+ paused until (\d+)$/.exec(message);
  const resetMs = deadline ? Number(deadline[1]) * 1000 : 0;
  if (resetMs > 0 && Number.isSafeInteger(resetMs)) {
    backendDeadlineVersion += 1;
    backendDeadlineUntil = Math.max(
      backendDeadlineUntil,
      resetMs > Date.now() ? resetMs : Date.now() + MIN_PAUSE_MS,
    );
    publish(backendDeadlineUntil);
    return;
  }
  if (pausedUntil > refusedAt) return;
  publish(refusedAt + DEFAULT_PAUSE_MS);
  const versionAtLookup = backendDeadlineVersion;
  try {
    const limit = await githubRateLimit(path);
    if (versionAtLookup !== backendDeadlineVersion) return;
    const settled = Date.now();
    publish(
      limit.graphql_remaining > 0
        ? settled + MIN_PAUSE_MS
        : pauseUntil(limit.graphql_reset, settled),
    );
  } catch {
    // External: When GitHub cannot report the reset time, the existing pause still applies.
  }
}

export function useRateLimitPause(): number {
  const until = useSyncExternalStore(subscribe, getPausedUntil, getPausedUntil);

  useEffect(() => {
    if (until === 0) return;
    const delay = until - Date.now();
    if (delay <= 0) {
      clearRateLimitPause();
      return;
    }
    const timer = setTimeout(clearRateLimitPause, delay);
    return () => clearTimeout(timer);
  }, [until]);

  return until > Date.now() ? until : 0;
}
