import { groupForRow, rowKey, type PrGroupId, type PrRow } from "@/lib/pr-overview";

export interface PrSnapshotEntry {
  key: string;
  row: PrRow;
  group: PrGroupId;
  checks: string | null;
}

export interface PrSnapshot {
  entries: Map<string, PrSnapshotEntry>;
  roots: Set<string>;
}

export type PrEventKind = "review-requested" | "checks-failed";

export interface PrEvent {
  kind: PrEventKind;
  row: PrRow;
}

export function snapshotRows(
  rows: PrRow[],
  viewerByRoot: Map<string, string | null>,
): PrSnapshot {
  const entries = new Map<string, PrSnapshotEntry>();
  const roots = new Set<string>();
  for (const row of rows) {
    roots.add(row.projectRoot);
    const key = rowKey(row);
    entries.set(key, {
      key,
      row,
      group: groupForRow(row, viewerByRoot.get(row.projectRoot) ?? null),
      checks: row.checks,
    });
  }
  for (const root of viewerByRoot.keys()) roots.add(root);
  return { entries, roots };
}

const armKey = (key: string, kind: PrEventKind) => `${key}\u0000${kind}`;

export interface DetectResult {
  events: PrEvent[];
  fired: Set<string>;
}

export function detectPrEvents(
  previous: PrSnapshot | null,
  next: PrSnapshot,
  fired: ReadonlySet<string>,
): DetectResult {
  const stillTrue = new Set<string>();
  const events: PrEvent[] = [];

  for (const entry of next.entries.values()) {
    const needsReview = entry.group === "review";
    const isYoursAndRed = entry.group === "yours" && entry.checks === "failing";

    const reviewArm = armKey(entry.key, "review-requested");
    const ciArm = armKey(entry.key, "checks-failed");
    if (needsReview) stillTrue.add(reviewArm);
    if (isYoursAndRed) stillTrue.add(ciArm);

    if (!previous || !previous.roots.has(entry.row.projectRoot)) continue;

    const before = previous.entries.get(entry.key) ?? null;

    if (needsReview && before?.group !== "review" && !fired.has(reviewArm)) {
      events.push({ kind: "review-requested", row: entry.row });
    }

    // Only a pull request that *was* green, running or unreported and is
    // now red. A row arriving already-failing is not a transition this
    // session watched happen — it is the same backlog the badge counts.
    //
    // `before.checks == null` is excluded for the same reason and it is
    // the one the two-phase fetch introduced: a row paints before its
    // rollup lands, so *every* red pull request passes through
    // unknown→failing on its way onto the page. Firing on that would
    // turn the split fetch into a toast for every failing pull request,
    // once per session, which is precisely the backlog announcement the
    // baseline rules above exist to prevent.
    if (
      isYoursAndRed &&
      before != null &&
      before.checks != null &&
      before.checks !== "failing" &&
      !fired.has(ciArm)
    ) {
      events.push({ kind: "checks-failed", row: entry.row });
    }
  }

  const nextFired = new Set<string>();
  for (const arm of stillTrue) nextFired.add(arm);
  for (const event of events) {
    nextFired.add(armKey(rowKey(event.row), event.kind));
  }

  return { events, fired: nextFired };
}
