import type { PrOverviewItem } from "@/tauri/types";

export interface PrRow extends PrOverviewItem {
  projectRoot: string;
  repo: string | null;
  providerKind: string;
  state?: string;
  carried?: boolean;
}

export type PrGroupId = "review" | "yours" | "watching";

export const GROUP_ORDER: PrGroupId[] = ["review", "yours", "watching"];

export const GROUP_LABEL: Record<PrGroupId, string> = {
  review: "Needs your review",
  yours: "Yours",
  watching: "Watching",
};

export function rowKey(row: { projectRoot: string; number: number }): string {
  return `${row.projectRoot}\u0000${row.number}`;
}

function sameLogin(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

export function groupForRow(row: PrRow, viewer: string | null): PrGroupId {
  if (!viewer) return "watching";
  if (row.review_requested_from.some((login) => sameLogin(login, viewer))) {
    return "review";
  }
  if (sameLogin(row.author, viewer)) return "yours";
  return "watching";
}

function byUpdatedDesc(a: PrRow, b: PrRow): number {
  const ta = a.updated_at ? Date.parse(a.updated_at) : 0;
  const tb = b.updated_at ? Date.parse(b.updated_at) : 0;
  return tb - ta;
}

export interface PrGroup {
  id: PrGroupId;
  rows: PrRow[];
}

export function groupRows(
  rows: PrRow[],
  viewerByRoot: Map<string, string | null>,
): PrGroup[] {
  const buckets: Record<PrGroupId, PrRow[]> = {
    review: [],
    yours: [],
    watching: [],
  };
  for (const row of rows) {
    buckets[groupForRow(row, viewerByRoot.get(row.projectRoot) ?? null)].push(row);
  }
  return GROUP_ORDER.map((id) => ({ id, rows: buckets[id].sort(byUpdatedDesc) }));
}

export interface PrSearch {
  text: string;
  isDraft: boolean | null;
  ci: string | null;
  author: string | null;
}

const CI_ALIASES: Record<string, string> = {
  failing: "failing",
  failed: "failing",
  fail: "failing",
  red: "failing",
  passing: "passing",
  passed: "passing",
  pass: "passing",
  green: "passing",
  pending: "pending",
  running: "pending",
  none: "none",
};

/**
 * Split `is:draft ci:failing windows` into filters and words.
 *
 * Unknown tokens stay in the free text on purpose: `fix:` is a plausible
 * thing to type in a title search, and silently dropping the part of the
 * query the parser didn't recognise makes the result list a lie.
 */
export function parsePrSearch(query: string): PrSearch {
  const search: PrSearch = { text: "", isDraft: null, ci: null, author: null };
  const words: string[] = [];
  for (const part of query.trim().split(/\s+/).filter(Boolean)) {
    const [rawKey, ...rest] = part.split(":");
    const value = rest.join(":").toLowerCase();
    const key = rawKey.toLowerCase();
    if (key === "is" && (value === "draft" || value === "ready")) {
      search.isDraft = value === "draft";
      continue;
    }
    if (key === "ci" && CI_ALIASES[value]) {
      search.ci = CI_ALIASES[value];
      continue;
    }
    if (key === "author" && value) {
      search.author = value;
      continue;
    }
    words.push(part.toLowerCase());
  }
  search.text = words.join(" ");
  return search;
}

export function matchesPrSearch(row: PrRow, search: PrSearch): boolean {
  if (search.isDraft != null && row.is_draft !== search.isDraft) return false;
  if (search.ci != null && row.checks !== search.ci) return false;
  if (search.author != null && !row.author.toLowerCase().includes(search.author)) {
    return false;
  }
  if (search.text) {
    const haystack = [
      row.title,
      row.author,
      row.repo ?? "",
      row.head_branch ?? "",
      `#${row.number}`,
      `!${row.number}`,
    ]
      .join(" ")
      .toLowerCase();
    return search.text.split(" ").every((word) => haystack.includes(word));
  }
  return true;
}

export function badgeKeys(
  rows: PrRow[],
  viewerByRoot: Map<string, string | null>,
): string[] {
  const keys = new Set<string>();
  for (const row of rows) {
    const viewer = viewerByRoot.get(row.projectRoot) ?? null;
    if (!viewer) continue;
    const group = groupForRow(row, viewer);
    if (group === "review") keys.add(rowKey(row));
    else if (group === "yours" && row.checks === "failing") keys.add(rowKey(row));
  }
  return [...keys];
}

export function badgeCount(keys: string[], seen: ReadonlySet<string>): number {
  return keys.filter((key) => !seen.has(key)).length;
}

export function badgeLabel(count: number): string {
  return count > 9 ? "9+" : String(count);
}

export interface PlanEntry {
  key: string;
  groupId: PrGroupId;
}

export interface FrozenPlan {
  entries: PlanEntry[];
  moved: Set<string>;
}

export function freezePlan(
  next: PlanEntry[],
  snapshot: PlanEntry[] | null,
): FrozenPlan {
  if (!snapshot) return { entries: next, moved: new Set() };

  const nextByKey = new Map(next.map((entry) => [entry.key, entry]));
  const held: PlanEntry[] = [];
  const seen = new Set<string>();
  for (const entry of snapshot) {
    if (!nextByKey.has(entry.key)) continue;
    held.push(entry);
    seen.add(entry.key);
  }

  const moved = new Set<string>();
  const arrived = next.filter((entry) => !seen.has(entry.key));
  for (const entry of arrived) moved.add(entry.key);

  const nextOrder = next.filter((entry) => seen.has(entry.key)).map((e) => e.key);
  for (let i = 0; i < held.length; i++) {
    const before = held[i];
    if (before.key !== nextOrder[i]) moved.add(before.key);
    const after = nextByKey.get(before.key);
    if (after && before.groupId !== after.groupId) moved.add(before.key);
  }

  return { entries: [...held, ...arrived], moved };
}

export function applyPlan(rows: PrRow[], entries: PlanEntry[]): PrGroup[] {
  const byKey = new Map(rows.map((row) => [rowKey(row), row]));
  const buckets: Record<PrGroupId, PrRow[]> = { review: [], yours: [], watching: [] };
  for (const entry of entries) {
    const row = byKey.get(entry.key);
    if (row) buckets[entry.groupId].push(row);
  }
  return GROUP_ORDER.map((id) => ({ id, rows: buckets[id] }));
}

export function planOf(groups: PrGroup[]): PlanEntry[] {
  return groups.flatMap((group) =>
    group.rows.map((row) => ({ key: rowKey(row), groupId: group.id })),
  );
}
