import { parseDiff, type DiffLine } from "./diff-parser";

export type PrFileStatus = "added" | "deleted" | "renamed" | "modified";

export interface PrDiffFile {
  path: string;
  oldPath: string | null;
  status: PrFileStatus;
  patch: string;
  lines: DiffLine[];
  additions: number;
  deletions: number;
  binary: boolean;
  generated: boolean;
}

export const LARGE_FILE_CHANGED_LINES = 2000;

export function changedLines(file: PrDiffFile): number {
  return file.additions + file.deletions;
}

export function isLargeFile(file: PrDiffFile): boolean {
  return !file.binary && changedLines(file) > LARGE_FILE_CHANGED_LINES;
}

export function isRenderable(file: PrDiffFile): boolean {
  return !file.binary && !file.generated;
}

const GENERATED_PATTERNS = [
  /(^|\/)package-lock\.json$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)Cargo\.lock$/,
  /(^|\/)bun\.lockb?$/,
  /(^|\/)composer\.lock$/,
  /(^|\/)go\.sum$/,
  /\.min\.(js|css)$/,
  /\.(snap|map)$/,
];

export function isGeneratedPath(path: string): boolean {
  return GENERATED_PATTERNS.some((re) => re.test(path));
}

function stripPrefix(p: string): string {
  if (p.startsWith("a/") || p.startsWith("b/")) return p.slice(2);
  return p;
}

export function splitDiffFiles(text: string): PrDiffFile[] {
  if (!text) return [];
  const files: PrDiffFile[] = [];
  const lines = text.split(/\r?\n/);

  let start = -1;
  for (let i = 0; i <= lines.length; i++) {
    const isHeader = i < lines.length && lines[i].startsWith("diff --git ");
    if (isHeader || i === lines.length) {
      if (start >= 0) {
        const file = buildFile(lines.slice(start, i));
        if (file) files.push(file);
      }
      start = isHeader ? i : -1;
    }
  }
  return files;
}

function buildFile(chunk: string[]): PrDiffFile | null {
  const patch = chunk.join("\n");
  let oldPath: string | null = null;
  let newPath: string | null = null;
  let binary = false;
  let inHunk = false;
  let additions = 0;
  let deletions = 0;
  let renamedFrom: string | null = null;
  let renamedTo: string | null = null;

  for (const raw of chunk) {
    if (!inHunk) {
      if (raw.startsWith("--- ")) {
        const p = raw.slice(4);
        oldPath = p === "/dev/null" ? null : stripPrefix(p);
        continue;
      }
      if (raw.startsWith("+++ ")) {
        const p = raw.slice(4);
        newPath = p === "/dev/null" ? null : stripPrefix(p);
        continue;
      }
      if (raw.startsWith("rename from ")) renamedFrom = raw.slice(12);
      if (raw.startsWith("rename to ")) renamedTo = raw.slice(10);
      if (raw.startsWith("GIT binary patch") || /^Binary files .* differ$/.test(raw)) {
        binary = true;
      }
    }
    if (raw.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith("+")) additions++;
    else if (raw.startsWith("-")) deletions++;
  }

  if (!oldPath && !newPath) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(chunk[0] ?? "");
    if (m) {
      oldPath = m[1];
      newPath = m[2];
    }
  }
  oldPath ??= renamedFrom;
  newPath ??= renamedTo;

  const path = newPath ?? oldPath;
  if (!path) return null;

  const status: PrFileStatus = !newPath
    ? "deleted"
    : !oldPath
      ? "added"
      : oldPath !== newPath
        ? "renamed"
        : "modified";

  return {
    path,
    oldPath,
    status,
    patch,
    lines: binary ? [] : parseDiff(patch),
    additions,
    deletions,
    binary,
    generated: isGeneratedPath(path),
  };
}

function sameIgnoringWhitespace(a: string, b: string): boolean {
  return a.replace(/\s+/g, "") === b.replace(/\s+/g, "");
}

export function ignoreWhitespace(lines: DiffLine[]): DiffLine[] {
  const out: DiffLine[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type !== "del") {
      out.push(lines[i]);
      i++;
      continue;
    }
    const dels: DiffLine[] = [];
    while (i < lines.length && lines[i].type === "del") dels.push(lines[i++]);
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i].type === "add") adds.push(lines[i++]);

    const foldable =
      dels.length === adds.length &&
      dels.every((d, j) => sameIgnoringWhitespace(d.content, adds[j].content));
    if (foldable) {
      for (let j = 0; j < adds.length; j++) {
        out.push({
          type: "context",
          content: adds[j].content,
          oldLine: dels[j].oldLine,
          newLine: adds[j].newLine,
        });
      }
    } else {
      out.push(...dels, ...adds);
    }
  }
  return out;
}
