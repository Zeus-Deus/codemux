import type { PrRow } from "@/lib/pr-overview";
import { isRecord } from "@/lib/is-record";

export const PR_SNAPSHOT_VERSION = 1;

const KEY_PREFIX = "codemux:pr-overview:v1:";

export const PR_SNAPSHOT_MAX_ROWS = 99;

export interface PrOverviewSnapshot {
  version: number;
  savedAt: number;
  rows: PrRow[];
  viewerByRoot: Record<string, string | null>;
}

function hashRoots(roots: readonly string[]): string {
  const joined = [...roots].sort().join("\u0000");
  let hash = 0x811c9dc5;
  for (let i = 0; i < joined.length; i++) {
    hash ^= joined.charCodeAt(i);
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function prSnapshotKey(roots: readonly string[]): string {
  return `${KEY_PREFIX}${hashRoots(roots)}`;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

const isString = (v: unknown): v is string => typeof v === "string";

const isOptionalString = (v: unknown): v is string | null => v === null || isString(v);

const isFiniteNumber = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

const isOptionalNumber = (v: unknown): v is number | null => v === null || isFiniteNumber(v);

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every(isString);

function validateRow(value: unknown): PrRow | null {
  if (!isRecord(value)) return null;
  if (!isFiniteNumber(value.number)) return null;
  if (!isString(value.projectRoot) || value.projectRoot === "") return null;
  if (!isString(value.title)) return null;
  if (!isString(value.author)) return null;
  if (!isString(value.url)) return null;
  if (!isString(value.providerKind)) return null;
  if (!isOptionalString(value.head_branch)) return null;
  if (!isOptionalString(value.review_decision)) return null;
  if (!isOptionalString(value.updated_at)) return null;
  if (!isOptionalString(value.repo)) return null;
  if (!isOptionalString(value.checks)) return null;
  if (typeof value.is_draft !== "boolean") return null;
  if (!isOptionalNumber(value.additions)) return null;
  if (!isOptionalNumber(value.deletions)) return null;
  if (!isStringArray(value.review_requested_from)) return null;
  if (value.state !== undefined && !isString(value.state)) return null;

  return {
    number: value.number,
    title: value.title,
    author: value.author,
    head_branch: value.head_branch,
    is_draft: value.is_draft,
    additions: value.additions,
    deletions: value.deletions,
    review_decision: value.review_decision,
    checks: value.checks,
    review_requested_from: [...value.review_requested_from],
    updated_at: value.updated_at,
    url: value.url,
    projectRoot: value.projectRoot,
    repo: value.repo,
    providerKind: value.providerKind,
    ...(isString(value.state) ? { state: value.state } : {}),
    carried: true,
  };
}

function validateSnapshot(value: unknown): PrOverviewSnapshot | null {
  if (!isRecord(value)) return null;
  if (value.version !== PR_SNAPSHOT_VERSION) return null;
  if (!isFiniteNumber(value.savedAt) || value.savedAt <= 0) return null;
  if (!Array.isArray(value.rows)) return null;
  if (!isRecord(value.viewerByRoot)) return null;

  const viewerByRoot: Record<string, string | null> = {};
  for (const [root, viewer] of Object.entries(value.viewerByRoot)) {
    if (!isOptionalString(viewer)) return null;
    viewerByRoot[root] = viewer;
  }

  const rows: PrRow[] = [];
  for (const raw of value.rows) {
    const row = validateRow(raw);
    if (!row) return null;
    rows.push(row);
  }

  return { version: PR_SNAPSHOT_VERSION, savedAt: value.savedAt, rows, viewerByRoot };
}

export function readPrOverviewSnapshot(
  roots: readonly string[],
): PrOverviewSnapshot | null {
  const store = storage();
  if (!store || roots.length === 0) return null;
  let raw: string | null = null;
  try {
    raw = store.getItem(prSnapshotKey(roots));
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return validateSnapshot(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writePrOverviewSnapshot(
  roots: readonly string[],
  rows: readonly PrRow[],
  viewerByRoot: ReadonlyMap<string, string | null>,
  now = Date.now(),
): void {
  const store = storage();
  if (!store || roots.length === 0) return;

  const snapshot: PrOverviewSnapshot = {
    version: PR_SNAPSHOT_VERSION,
    savedAt: now,
    rows: rows.slice(0, PR_SNAPSHOT_MAX_ROWS).map((row) => {
      const { carried: _carried, ...rest } = row;
      return rest;
    }),
    viewerByRoot: Object.fromEntries(viewerByRoot),
  };

  try {
    store.setItem(prSnapshotKey(roots), JSON.stringify(snapshot));
  } catch {
    // External: Storage quotas can prevent caching the snapshot for the next launch.
  }
}

export function clearPrOverviewSnapshot(roots?: readonly string[]): void {
  const store = storage();
  if (!store) return;
  try {
    if (roots && roots.length > 0) {
      store.removeItem(prSnapshotKey(roots));
      return;
    }
    const keys: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key?.startsWith(KEY_PREFIX)) keys.push(key);
    }
    for (const key of keys) store.removeItem(key);
  } catch {
    // Nothing to clear if the store won't talk to us.
  }
}
