import type { Attachment } from "@/stores/agent-chat-store";
import type { Skill } from "@/tauri/commands";

import {
  parseLeadingCommand,
  type CommandRegistryEntry,
  type DraftCommandKind,
} from "./command-tokens";
import { parseSkillTokens } from "./skill-tokens";

export interface AttachmentTokenMatch {
  start: number;
  end: number;
  token: string;
  basename: string;
  attachment: Attachment;
}

const FILE_TOKEN_RE =
  /(?<=^|\s)@(?!session:)([A-Za-z0-9._-]+)(?=[^A-Za-z0-9._-]|$)/g;

const ISSUE_TOKEN_RE = /(?<=^|\s)@#(\d+)(?=\D|$)/g;

const PR_TOKEN_RE = /(?<=^|\s)@!(\d+)(?=\D|$)/g;

const SESSION_TOKEN_RE =
  /(?<=^|\s)@session:([A-Za-z0-9._-]+)(?=[^A-Za-z0-9._-]|$)/g;

export function parseFileTokens(
  text: string,
  attachments: Attachment[],
): AttachmentTokenMatch[] {
  if (!text || attachments.length === 0) return [];

  const byLabel = new Map<string, Attachment>();
  for (const a of attachments) {
    if (a.kind !== "file" && a.kind !== "folder") continue;
    byLabel.set(a.metadata.label, a);
  }
  if (byLabel.size === 0) return [];

  const matches: AttachmentTokenMatch[] = [];
  FILE_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_TOKEN_RE.exec(text)) !== null) {
    const basename = m[1];
    if (!basename) continue;
    const attachment = byLabel.get(basename);
    if (!attachment) continue;
    matches.push({
      start: m.index,
      end: m.index + m[0].length,
      token: m[0],
      basename,
      attachment,
    });
  }
  return matches;
}

export function parsePrTokens(
  text: string,
  attachments: Attachment[],
): AttachmentTokenMatch[] {
  if (!text || attachments.length === 0) return [];

  const byRef = new Map<string, Attachment>();
  for (const a of attachments) {
    if (a.kind !== "pr") continue;
    byRef.set(a.ref, a);
  }
  if (byRef.size === 0) return [];

  const matches: AttachmentTokenMatch[] = [];
  PR_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PR_TOKEN_RE.exec(text)) !== null) {
    const number = m[1];
    if (!number) continue;
    const attachment = byRef.get(`!${number}`);
    if (!attachment) continue;
    matches.push({
      start: m.index,
      end: m.index + m[0].length,
      token: m[0],
      basename: `!${number}`,
      attachment,
    });
  }
  return matches;
}

export function parseIssueTokens(
  text: string,
  attachments: Attachment[],
): AttachmentTokenMatch[] {
  if (!text || attachments.length === 0) return [];

  const byRef = new Map<string, Attachment>();
  for (const a of attachments) {
    if (a.kind !== "issue") continue;
    byRef.set(a.ref, a);
  }
  if (byRef.size === 0) return [];

  const matches: AttachmentTokenMatch[] = [];
  ISSUE_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ISSUE_TOKEN_RE.exec(text)) !== null) {
    const number = m[1];
    if (!number) continue;
    const attachment = byRef.get(`#${number}`);
    if (!attachment) continue;
    matches.push({
      start: m.index,
      end: m.index + m[0].length,
      token: m[0],
      basename: `#${number}`,
      attachment,
    });
  }
  return matches;
}

export function parseSessionTokens(
  text: string,
  attachments: Attachment[],
): AttachmentTokenMatch[] {
  if (!text || attachments.length === 0) return [];

  const byRef = new Map<string, Attachment>();
  for (const attachment of attachments) {
    if (attachment.kind !== "session") continue;
    byRef.set(attachment.metadata.mentionToken ?? attachment.ref, attachment);
  }
  if (byRef.size === 0) return [];

  const matches: AttachmentTokenMatch[] = [];
  SESSION_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SESSION_TOKEN_RE.exec(text)) !== null) {
    const mentionToken = match[1];
    if (!mentionToken) continue;
    const attachment = byRef.get(mentionToken);
    if (!attachment) continue;
    matches.push({
      start: match.index,
      end: match.index + match[0].length,
      token: match[0],
      basename: mentionToken,
      attachment,
    });
  }
  return matches;
}

export function activeAttachments(
  text: string,
  attachments: Attachment[],
): Attachment[] {
  if (attachments.length === 0) return attachments;
  const fileTokens = parseFileTokens(text, attachments);
  const issueTokens = parseIssueTokens(text, attachments);
  const prTokens = parsePrTokens(text, attachments);
  const sessionTokens = parseSessionTokens(text, attachments);
  const tokens = [
    ...fileTokens,
    ...issueTokens,
    ...prTokens,
    ...sessionTokens,
  ].sort(
    (a, b) => a.start - b.start,
  );
  const seenIds = new Set<string>();
  const out: Attachment[] = [];
  for (const t of tokens) {
    if (seenIds.has(t.attachment.id)) continue;
    seenIds.add(t.attachment.id);
    out.push(t.attachment);
  }
  for (const a of attachments) {
    if (a.kind === "image" && !seenIds.has(a.id)) {
      seenIds.add(a.id);
      out.push(a);
    }
  }
  return out;
}

/**
 * Combined plain / skill / attachment segments for the composer's
 * mirror overlay. Mirrors `segmentForHighlight` from skill-tokens but
 * folds in `@<basename>` matches. Plain runs preserve original
 * characters byte-for-byte so cursor positioning stays in lockstep
 * with the underlying textarea.
 */
export type DraftHighlightSegment =
  | { kind: "plain"; text: string }
  | { kind: "skill"; text: string; name: string }
  | {
      kind: "command";
      text: string;
      name: string;
      commandKind: DraftCommandKind;
    }
  | {
      kind: "attachment";
      text: string;
      basename: string;
      isLoading: boolean;
      hasError: boolean;
    }
  | {
      kind: "issue-attachment";
      text: string;
      ref: string;
      state: "open" | "closed";
      isLoading: boolean;
      hasError: boolean;
    }
  | {
      kind: "pr-attachment";
      text: string;
      ref: string;
      state: "open" | "merged" | "closed" | "draft";
      isLoading: boolean;
      hasError: boolean;
    }
  | {
      kind: "session-attachment";
      text: string;
      ref: string;
      provider: string;
      isLoading: boolean;
      hasError: boolean;
    };

interface RangeAnnotation {
  start: number;
  end: number;
  build: (text: string) => DraftHighlightSegment;
}

export function segmentDraftHighlight(
  text: string,
  skills: Skill[],
  attachments: Attachment[],
  commands: ReadonlyMap<string, CommandRegistryEntry> = new Map(),
): DraftHighlightSegment[] {
  if (!text) return [];

  const annotations: RangeAnnotation[] = [];

  const leading = parseLeadingCommand(text, commands);
  if (leading) {
    annotations.push({
      start: leading.start,
      end: leading.end,
      build: (slice) => ({
        kind: "command",
        text: slice,
        name: leading.name,
        commandKind: leading.kind,
      }),
    });
  }

  for (const m of parseSkillTokens(text, skills)) {
    if (leading && m.start === leading.start) continue;
    annotations.push({
      start: m.start,
      end: m.end,
      build: (slice) => ({ kind: "skill", text: slice, name: m.name }),
    });
  }
  for (const m of parseFileTokens(text, attachments)) {
    const isLoading = m.attachment.metadata.isLoading === true;
    const hasError = typeof m.attachment.metadata.error === "string";
    annotations.push({
      start: m.start,
      end: m.end,
      build: (slice) => ({
        kind: "attachment",
        text: slice,
        basename: m.basename,
        isLoading,
        hasError,
      }),
    });
  }
  for (const m of parseIssueTokens(text, attachments)) {
    const isLoading = m.attachment.metadata.isLoading === true;
    const hasError = typeof m.attachment.metadata.error === "string";
    const state: "open" | "closed" =
      m.attachment.metadata.state === "closed" ? "closed" : "open";
    annotations.push({
      start: m.start,
      end: m.end,
      build: (slice) => ({
        kind: "issue-attachment",
        text: slice,
        ref: m.basename,
        state,
        isLoading,
        hasError,
      }),
    });
  }
  for (const m of parsePrTokens(text, attachments)) {
    const isLoading = m.attachment.metadata.isLoading === true;
    const hasError = typeof m.attachment.metadata.error === "string";
    const raw = m.attachment.metadata.state;
    const state: "open" | "merged" | "closed" | "draft" =
      raw === "merged" || raw === "closed" || raw === "draft"
        ? raw
        : "open";
    annotations.push({
      start: m.start,
      end: m.end,
      build: (slice) => ({
        kind: "pr-attachment",
        text: slice,
        ref: m.basename,
        state,
        isLoading,
        hasError,
      }),
    });
  }
  for (const m of parseSessionTokens(text, attachments)) {
    const isLoading = m.attachment.metadata.isLoading === true;
    const hasError = typeof m.attachment.metadata.error === "string";
    annotations.push({
      start: m.start,
      end: m.end,
      build: (slice) => ({
        kind: "session-attachment",
        text: slice,
        ref: m.basename,
        provider: m.attachment.metadata.sourceProvider ?? "session",
        isLoading,
        hasError,
      }),
    });
  }

  if (annotations.length === 0) {
    return [{ kind: "plain", text }];
  }

  annotations.sort((a, b) => a.start - b.start);

  const out: DraftHighlightSegment[] = [];
  let cursor = 0;
  for (const ann of annotations) {
    if (ann.start > cursor) {
      out.push({ kind: "plain", text: text.slice(cursor, ann.start) });
    }
    out.push(ann.build(text.slice(ann.start, ann.end)));
    cursor = ann.end;
  }
  if (cursor < text.length) {
    out.push({ kind: "plain", text: text.slice(cursor) });
  }
  return out;
}
