import { useSyncExternalStore } from "react";
import {
  getDiffLayoutPreference,
  getHideWhitespacePreference,
  useSettingsStore,
  type DiffLayoutPreference,
} from "@/stores/settings-store";
import {
  indexDiffRows,
  reanchor,
  type AnchorSide,
  type DraftAnchor,
} from "@/lib/pr-anchor";

export type DraftKey = string;

export function draftKey(workspaceId: string, prNumber: number): DraftKey {
  return `${workspaceId}:${prNumber}`;
}

const reviewDrafts = new Map<DraftKey, string>();
const descriptionDrafts = new Map<DraftKey, string>();
const descriptionFolds = new Map<DraftKey, boolean>();
const lastVerdicts = new Map<DraftKey, string>();

let mergeStrategy = "squash";

export function getReviewDraft(key: DraftKey): string {
  return reviewDrafts.get(key) ?? "";
}

export function setReviewDraft(key: DraftKey, value: string): void {
  if (value) reviewDrafts.set(key, value);
  else reviewDrafts.delete(key);
}

export function clearReviewDraft(key: DraftKey): void {
  reviewDrafts.delete(key);
}

// Summary and Code can show the same thread. Keep its reply (including
// an in-flight send) through a tab switch or a trip back to the phone list.
interface ThreadReply {
  body: string;
  sending: boolean;
  error: string | null;
}
const emptyReply: ThreadReply = { body: "", sending: false, error: null };
const threadReplies = new Map<string, ThreadReply>();

export function useThreadReplyDraft(key: DraftKey, threadId: string) {
  const id = JSON.stringify([key, threadId]);
  const read = () => threadReplies.get(id) ?? emptyReply;
  const reply = useSyncExternalStore(subscribe, read, () => emptyReply);
  const update = (edit: (current: ThreadReply) => ThreadReply) => {
    const next = edit(read());
    if (next.body || next.sending || next.error) threadReplies.set(id, next);
    else threadReplies.delete(id);
    notify();
  };
  return [reply, update] as const;
}

export function getDescriptionDraft(key: DraftKey): string | undefined {
  return descriptionDrafts.get(key);
}

export function setDescriptionDraft(key: DraftKey, value: string): void {
  descriptionDrafts.set(key, value);
}

export function clearDescriptionDraft(key: DraftKey): void {
  descriptionDrafts.delete(key);
}

export function getDescriptionFold(key: DraftKey): boolean | undefined {
  return descriptionFolds.get(key);
}

export function setDescriptionFold(key: DraftKey, folded: boolean): void {
  descriptionFolds.set(key, folded);
}

export function getLastVerdict(key: DraftKey): string {
  return lastVerdicts.get(key) ?? "comment";
}

export function setLastVerdict(key: DraftKey, verdict: string): void {
  lastVerdicts.set(key, verdict);
}

export function getMergeStrategy(): string {
  return mergeStrategy;
}

export function setMergeStrategy(strategy: string): void {
  mergeStrategy = strategy;
}

export type DraftAnchorStatus = "pinned" | "moved" | "unanchored";

export interface LineDraft {
  id: string;
  path: string;
  side: AnchorSide;
  line: number;
  startLine: number | null;
  lineText: string;
  startLineText: string | null;
  contextBefore: string | null;
  contextAfter: string | null;
  hunkHeader: string;
  headOidAtDraft: string;
  body: string;
  status: DraftAnchorStatus;
  movedFrom: number | null;
}

export type NewLineDraft = Omit<LineDraft, "id" | "status" | "movedFrom">;

const lineDrafts = new Map<DraftKey, LineDraft[]>();
const diffSnapshots = new Map<DraftKey, Map<string, string>>();
const viewedFiles = new Map<DraftKey, Set<string>>();

/** Switching desktops reloads the document and drops these in-memory edits. */
export function hasUnsavedReviewDrafts(): boolean {
  if (reviewDrafts.size || descriptionDrafts.size || lineDrafts.size) return true;
  for (const reply of threadReplies.values()) {
    if (reply.body || reply.sending) return true;
  }
  return false;
}

const EMPTY: LineDraft[] = [];
const EMPTY_SET: ReadonlySet<string> = new Set();

let seq = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function put(key: DraftKey, next: LineDraft[]): void {
  if (next.length) lineDrafts.set(key, next);
  else lineDrafts.delete(key);
  notify();
}

export function getLineDrafts(key: DraftKey): LineDraft[] {
  return lineDrafts.get(key) ?? EMPTY;
}

export function useLineDrafts(key: DraftKey): LineDraft[] {
  return useSyncExternalStore(subscribe, () => getLineDrafts(key), () => EMPTY);
}

export function addLineDraft(key: DraftKey, draft: NewLineDraft): LineDraft {
  const created: LineDraft = {
    ...draft,
    id: `note-${++seq}`,
    status: "pinned",
    movedFrom: null,
  };
  put(key, [...getLineDrafts(key), created]);
  return created;
}

export function updateLineDraft(
  key: DraftKey,
  id: string,
  patch: Partial<LineDraft>,
): void {
  put(
    key,
    getLineDrafts(key).map((d) => (d.id === id ? { ...d, ...patch } : d)),
  );
}

export function removeLineDraft(key: DraftKey, id: string): void {
  put(
    key,
    getLineDrafts(key).filter((d) => d.id !== id),
  );
}

export function clearLineDrafts(key: DraftKey): void {
  put(key, []);
}

export function draftCounts(drafts: LineDraft[]): {
  notes: number;
  files: number;
  unanchored: number;
} {
  return {
    notes: drafts.length,
    files: new Set(drafts.map((d) => d.path)).size,
    unanchored: drafts.filter((d) => d.status === "unanchored").length,
  };
}

export function putDiffSnapshot(key: DraftKey, headOid: string, diff: string): void {
  let snapshots = diffSnapshots.get(key);
  if (!snapshots) {
    snapshots = new Map();
    diffSnapshots.set(key, snapshots);
  }
  if (snapshots.has(headOid)) return;
  if (snapshots.size >= 3) {
    const oldest = snapshots.keys().next().value;
    if (oldest) snapshots.delete(oldest);
  }
  snapshots.set(headOid, diff);
}

export function getDiffSnapshot(key: DraftKey, headOid: string): string | null {
  return diffSnapshots.get(key)?.get(headOid) ?? null;
}

export function toggleFileViewed(key: DraftKey, path: string): void {
  const set = new Set(viewedFiles.get(key) ?? EMPTY_SET);
  if (set.has(path)) set.delete(path);
  else set.add(path);
  viewedFiles.set(key, set);
  notify();
}

export function useViewedFiles(key: DraftKey): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => viewedFiles.get(key) ?? EMPTY_SET,
    () => EMPTY_SET,
  );
}

export type DiffLayout = DiffLayoutPreference;

export function getDiffLayout(): DiffLayout {
  return getDiffLayoutPreference();
}

export function setDiffLayout(layout: DiffLayout): void {
  useSettingsStore.getState().set("diff.layout", layout);
}

export function getIgnoreWhitespace(): boolean {
  return getHideWhitespacePreference();
}

export function setIgnoreWhitespace(value: boolean): void {
  useSettingsStore
    .getState()
    .set("diff.hide_whitespace", value ? "true" : "false");
}

export interface ReanchorSummary {
  moved: number;
  unanchored: number;
  unchanged: number;
}

function anchorOf(draft: LineDraft, which: "start" | "end"): DraftAnchor {
  return which === "end"
    ? {
        path: draft.path,
        side: draft.side,
        line: draft.line,
        text: draft.lineText,
        contextBefore: draft.startLine == null ? draft.contextBefore : null,
        contextAfter: draft.contextAfter,
      }
    : {
        path: draft.path,
        side: draft.side,
        line: draft.startLine!,
        text: draft.startLineText!,
        contextBefore: draft.contextBefore,
        contextAfter: null,
      };
}

export function reanchorLineDrafts(
  key: DraftKey,
  diffText: string,
  headOid: string,
): ReanchorSummary {
  const drafts = getLineDrafts(key);
  if (!drafts.length) return { moved: 0, unanchored: 0, unchanged: 0 };

  const index = indexDiffRows(diffText);
  const summary: ReanchorSummary = { moved: 0, unanchored: 0, unchanged: 0 };

  const next = drafts.map((draft): LineDraft => {
    if (draft.headOidAtDraft === headOid && draft.status !== "unanchored") {
      summary.unchanged++;
      return draft;
    }

    const end = reanchor(anchorOf(draft, "end"), index);
    const start =
      draft.startLine != null && draft.startLineText != null
        ? reanchor(anchorOf(draft, "start"), index)
        : null;

    const lostRange = start != null && start.status === "lost";
    if (end.status === "lost" || lostRange) {
      summary.unanchored++;
      return { ...draft, status: "unanchored" };
    }

    const newStart = start?.status === "reanchored" ? start.line : null;
    if (draft.startLine != null && (newStart == null || newStart >= end.line)) {
      summary.unanchored++;
      return { ...draft, status: "unanchored" };
    }

    const moved = end.moved || (newStart != null && newStart !== draft.startLine);
    if (moved) summary.moved++;
    else summary.unchanged++;

    return {
      ...draft,
      line: end.line,
      startLine: newStart,
      hunkHeader: end.hunk,
      headOidAtDraft: headOid,
      status: moved ? "moved" : "pinned",
      movedFrom: moved ? (draft.movedFrom ?? draft.line) : null,
    };
  });

  put(key, next);
  return summary;
}

export function submitBlockedReason(
  drafts: LineDraft[],
  headOid: string | null,
): string | null {
  const unanchored = drafts.filter((d) => d.status === "unanchored");
  if (unanchored.length) {
    const files = new Set(unanchored.map((d) => d.path)).size;
    return `${unanchored.length === 1 ? "1 note" : `${unanchored.length} notes`} on ${
      files === 1 ? "1 file" : `${files} files`
    } no longer match a line. The host rejects a review if any one of its comments doesn't resolve, so all of them would fail.`;
  }
  if (headOid) {
    const stale = drafts.filter((d) => d.headOidAtDraft !== headOid);
    if (stale.length) {
      return `${
        stale.length === 1 ? "1 note was" : `${stale.length} notes were`
      } written against an older version of this branch. Re-anchor them first — sending them as they are would pin them to a commit nobody is looking at.`;
    }
  }
  return null;
}

export function _resetPrDrafts(): void {
  reviewDrafts.clear();
  threadReplies.clear();
  descriptionDrafts.clear();
  descriptionFolds.clear();
  lastVerdicts.clear();
  lineDrafts.clear();
  diffSnapshots.clear();
  viewedFiles.clear();
  mergeStrategy = "squash";
  useSettingsStore.setState((s) => {
    const {
      "diff.layout": _layout,
      "diff.hide_whitespace": _whitespace,
      ...settings
    } = s.settings;
    return { settings };
  });
  seq = 0;
  notify();
}
