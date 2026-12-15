import type { CommitSummary } from "@/tauri/types";

export type DraftSource = "commits" | "branch" | "none";

export interface DraftedField {
  value: string;
  source: DraftSource;
}

export function humanizeBranch(branch: string | null): string {
  if (!branch) return "";
  const withoutOwner = branch.replace(/^[^/]+\/(?=.*\/)/, "");
  const stripped = withoutOwner.replace(
    /^(feat|feature|fix|hotfix|chore|docs|refactor|test|perf|build|ci|style)[/_-]/i,
    "",
  );
  const words = stripped
    .replace(/[/_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!words) return "";
  return words.charAt(0).toUpperCase() + words.slice(1);
}

interface Conventional {
  type: string;
  scope: string | null;
  rest: string;
}

const CONVENTIONAL = /^([a-z]+)(?:\(([^)]+)\))?!?:\s*(.+)$/i;

export function parseConventional(subject: string): Conventional | null {
  const match = CONVENTIONAL.exec(subject.trim());
  if (!match) return null;
  return {
    type: match[1].toLowerCase(),
    scope: match[2]?.trim() || null,
    rest: match[3].trim(),
  };
}

function commonPrefix(parsed: Conventional[]): string | null {
  if (parsed.length === 0) return null;
  const type = parsed[0].type;
  if (!parsed.every((c) => c.type === type)) return null;
  const scope = parsed[0].scope;
  const sameScope = parsed.every((c) => c.scope === scope);
  return sameScope && scope ? `${type}(${scope})` : type;
}

function commonWordPrefix(texts: string[]): string[] {
  if (texts.length === 0) return [];
  const split = texts.map((t) => t.split(/\s+/).filter(Boolean));
  const shared: string[] = [];
  for (let i = 0; i < split[0].length; i++) {
    const word = split[0][i];
    if (!split.every((words) => words[i]?.toLowerCase() === word.toLowerCase())) break;
    shared.push(word);
  }
  return shared;
}

export function draftTitle(
  commits: CommitSummary[],
  branch: string | null,
): DraftedField {
  const branchTitle = humanizeBranch(branch);

  if (commits.length === 0) {
    return { value: branchTitle, source: branchTitle ? "branch" : "none" };
  }
  if (commits.length === 1) {
    const subject = commits[0].subject.trim();
    if (subject) return { value: subject, source: "commits" };
    return { value: branchTitle, source: branchTitle ? "branch" : "none" };
  }

  const subjects = [...commits].reverse().map((c) => c.subject.trim()).filter(Boolean);
  const parsed = subjects.map(parseConventional);
  if (parsed.every((p): p is Conventional => p !== null)) {
    const prefix = commonPrefix(parsed);
    if (prefix) {
      const shared = commonWordPrefix(parsed.map((p) => p.rest));
      const summary =
        shared.length >= 2 ? shared.join(" ") : branchTitle.toLowerCase();
      if (summary) return { value: `${prefix}: ${summary}`, source: "commits" };
    }
  }

  return { value: branchTitle, source: branchTitle ? "branch" : "none" };
}

const TRAILER =
  /^(co-authored-by|signed-off-by|reviewed-by|refs|closes|fixes|resolves|change-id|see-also)\s*:/i;

const VERIFICATION_LINE = /^(verification|verified|tested|test plan|testing)\s*[:·-]\s*(.+)$/i;

function withoutTrailers(body: string): string {
  return body
    .split("\n")
    .filter((line) => !TRAILER.test(line.trim()))
    .join("\n")
    .trim();
}

export function verificationFrom(commits: CommitSummary[]): string | null {
  for (const commit of commits) {
    for (const line of commit.body.split("\n")) {
      const match = VERIFICATION_LINE.exec(line.trim());
      if (match && match[2].trim()) return match[2].trim();
    }
  }
  return null;
}

export function draftBody(commits: CommitSummary[]): DraftedField {
  if (commits.length === 0) return { value: "", source: "none" };

  const verification = verificationFrom(commits);
  const suffix = verification ? `\n\nVerification · ${verification}` : "";

  if (commits.length === 1) {
    const body = withoutTrailers(commits[0].body);
    if (body) return { value: body, source: "commits" };
    return verification
      ? { value: suffix.trim(), source: "commits" }
      : { value: "", source: "none" };
  }

  const bullets = [...commits]
    .reverse()
    .map((c) => c.subject.trim())
    .filter(Boolean)
    .map((subject) => `- ${subject}`);
  if (bullets.length === 0) return { value: "", source: "none" };
  return { value: `${bullets.join("\n")}${suffix}`, source: "commits" };
}

export const GITHUB_TEMPLATE_PATHS = [
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE/default.md",
  "PULL_REQUEST_TEMPLATE.md",
  "pull_request_template.md",
  "docs/PULL_REQUEST_TEMPLATE.md",
] as const;

export const GITLAB_TEMPLATE_DIR = ".gitlab/merge_request_templates";

export function joinPath(root: string, relative: string): string {
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  const trimmed = root.replace(/[/\\]+$/, "");
  return `${trimmed}${sep}${relative.split("/").join(sep)}`;
}
