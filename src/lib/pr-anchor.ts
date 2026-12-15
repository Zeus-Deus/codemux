export type AnchorSide = "LEFT" | "RIGHT";

export interface AnchorRow {
  line: number;
  text: string;
  hunk: string;
}

export type AnchorIndex = Map<string, AnchorRow[]>;

export interface DraftAnchor {
  path: string;
  side: AnchorSide;
  line: number;
  text: string;
  contextBefore?: string | null;
  contextAfter?: string | null;
}

export type ReanchorResult =
  | { status: "reanchored"; line: number; hunk: string; moved: boolean }
  | { status: "lost"; reason: string };

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function keyOf(path: string, side: AnchorSide): string {
  return `${path}\u0000${side}`;
}

export function indexDiffRows(text: string): AnchorIndex {
  const index: AnchorIndex = new Map();
  if (!text) return index;

  let oldPath: string | null = null;
  let newPath: string | null = null;
  let oldNo = 0;
  let newNo = 0;
  let hunk: string | null = null;

  const push = (path: string | null, side: AnchorSide, row: AnchorRow) => {
    if (!path) return;
    const k = keyOf(path, side);
    const rows = index.get(k);
    if (rows) rows.push(row);
    else index.set(k, [row]);
  };

  // Split on either terminator. A diff can arrive with CRLF — a Windows
  // checkout of a fixture, or `gh` output on a Windows host — and every
  // decision below is made on the exact characters of a line: the `+`/`-`
  // prefixes, the `@@` header, a blank context line that must be `""`,
  // and the file paths that become index keys. A stray trailing \r turns
  // the path key into one nothing looks up and ends the hunk body at the
  // first blank line, which silently renumbers everything after it.
  //
  // A diff that ends in a newline splits into a final `""`. That empty
  // string is not a row — but the blank-context rule below would index it
  // as one, inventing a context line one past the end of the last hunk on
  // both sides. Drop exactly one trailing `""`; interior blanks are real
  // blank context and must stay.
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  for (const raw of lines) {
    if (raw.startsWith("diff --git ")) {
      oldPath = null;
      newPath = null;
      hunk = null;
      continue;
    }
    if (!hunk && raw.startsWith("--- ")) {
      const p = raw.slice(4);
      oldPath = p === "/dev/null" ? null : stripPathPrefix(p);
      continue;
    }
    if (!hunk && raw.startsWith("+++ ")) {
      const p = raw.slice(4);
      newPath = p === "/dev/null" ? null : stripPathPrefix(p);
      continue;
    }

    const m = HUNK_RE.exec(raw);
    if (m) {
      oldNo = parseInt(m[1], 10);
      newNo = parseInt(m[2], 10);
      hunk = raw;
      continue;
    }
    if (!hunk) continue;

    const rightPath = newPath;
    const leftPath = newPath ?? oldPath;

    if (raw.startsWith("+")) {
      push(rightPath, "RIGHT", { line: newNo, text: raw.slice(1), hunk });
      newNo++;
    } else if (raw.startsWith("-")) {
      push(leftPath, "LEFT", { line: oldNo, text: raw.slice(1), hunk });
      oldNo++;
    } else if (raw.startsWith(" ") || raw === "") {
      const text = raw.slice(1);
      push(rightPath, "RIGHT", { line: newNo, text, hunk });
      push(leftPath, "LEFT", { line: oldNo, text, hunk });
      oldNo++;
      newNo++;
    } else if (raw.startsWith("\\")) {
      continue;
    } else {
      hunk = null;
    }
  }

  return index;
}

function stripPathPrefix(p: string): string {
  if (p.startsWith("a/") || p.startsWith("b/")) return p.slice(2);
  return p;
}

export function rowsFor(
  index: AnchorIndex,
  path: string,
  side: AnchorSide,
): AnchorRow[] {
  return index.get(keyOf(path, side)) ?? [];
}

export function anchorContext(
  index: AnchorIndex,
  path: string,
  side: AnchorSide,
  line: number,
): { text: string; contextBefore: string | null; contextAfter: string | null; hunk: string } | null {
  const rows = rowsFor(index, path, side);
  const i = rows.findIndex((r) => r.line === line);
  if (i < 0) return null;
  return {
    text: rows[i].text,
    contextBefore: i > 0 ? rows[i - 1].text : null,
    contextAfter: i + 1 < rows.length ? rows[i + 1].text : null,
    hunk: rows[i].hunk,
  };
}

export function reanchor(anchor: DraftAnchor, index: AnchorIndex): ReanchorResult {
  const rows = rowsFor(index, anchor.path, anchor.side);
  const want = anchor.text.replace(/\s+$/, "");

  let candidates: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].text.replace(/\s+$/, "") === want) candidates.push(i);
  }

  if (candidates.length === 0) {
    return { status: "lost", reason: "line text absent from new diff" };
  }

  if (candidates.length > 1) {
    const before = anchor.contextBefore;
    const after = anchor.contextAfter;
    if (before != null || after != null) {
      const filtered = candidates.filter((i) => {
        const b = i > 0 ? rows[i - 1].text : null;
        const a = i + 1 < rows.length ? rows[i + 1].text : null;
        if (before != null && b != null && trimEnd(b) !== trimEnd(before)) return false;
        if (after != null && a != null && trimEnd(a) !== trimEnd(after)) return false;
        return true;
      });
      if (filtered.length > 0) candidates = filtered;
    }
  }

  if (candidates.length > 1) {
    candidates.sort(
      (x, y) => Math.abs(rows[x].line - anchor.line) - Math.abs(rows[y].line - anchor.line),
    );
    const d0 = Math.abs(rows[candidates[0]].line - anchor.line);
    const d1 = Math.abs(rows[candidates[1]].line - anchor.line);
    if (d0 === d1) {
      return { status: "lost", reason: "ambiguous: multiple equal matches" };
    }
    candidates = candidates.slice(0, 1);
  }

  const row = rows[candidates[0]];
  return {
    status: "reanchored",
    line: row.line,
    hunk: row.hunk,
    moved: row.line !== anchor.line,
  };
}

function trimEnd(s: string): string {
  return s.replace(/\s+$/, "");
}
