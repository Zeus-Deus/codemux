import type { ChatViewItem, ToolCallItem } from "./types";
import { isRecord } from "@/lib/is-record";

const POSIX_ABSOLUTE = /^\//;
const WINDOWS_ABSOLUTE = /^[a-zA-Z]:[\\/]/;
const DIRECTORY_KEYS = new Set([
  "cwd",
  "workdir",
  "workingDirectory",
  "working_directory",
]);

const CONTENT_KEYS = new Set([
  "content",
  "contents",
  "prompt",
  "text",
  "body",
  "message",
  "description",
  "instructions",
  "patch",
  "diff",
  "old_string",
  "new_string",
  "old_str",
  "new_str",
]);

function isAbsoluteDirectory(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    (POSIX_ABSOLUTE.test(value) || WINDOWS_ABSOLUTE.test(value))
  );
}

function directoryFromStructuredInput(input: unknown): string | null {
  if (Array.isArray(input)) {
    for (let index = input.length - 1; index >= 0; index -= 1) {
      const found = directoryFromStructuredInput(input[index]);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(input)) return null;

  for (const key of DIRECTORY_KEYS) {
    const value = input[key];
    if (isAbsoluteDirectory(value)) return value;
  }
  for (const [key, value] of Object.entries(input).reverse()) {
    if (CONTENT_KEYS.has(key)) continue;
    const found = directoryFromStructuredInput(value);
    if (found) return found;
  }
  return null;
}

function directoryFromFreeformInput(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const matches = [
    ...input.matchAll(
      /["'](?:cwd|workdir|workingDirectory|working_directory)["']\s*:\s*["']([^"'\r\n]+)["']/g,
    ),
  ];
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const candidate = matches[index]?.[1];
    if (isAbsoluteDirectory(candidate)) return candidate;
  }
  return null;
}

function directoryFromShallowFreeform(input: unknown): string | null {
  if (typeof input === "string") return directoryFromFreeformInput(input);
  if (Array.isArray(input)) return directoryFromFreeformList(input);
  if (!isRecord(input)) return null;
  for (const [key, value] of Object.entries(input).reverse()) {
    if (CONTENT_KEYS.has(key)) continue;
    const found =
      typeof value === "string"
        ? directoryFromFreeformInput(value)
        : Array.isArray(value)
          ? directoryFromFreeformList(value)
          : null;
    if (found) return found;
  }
  return null;
}

function directoryFromFreeformList(values: readonly unknown[]): string | null {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const found = directoryFromFreeformInput(values[index]);
    if (found) return found;
  }
  return null;
}

export function toolCallReferenceCwd(input: unknown): string | null {
  return directoryFromStructuredInput(input) ?? directoryFromShallowFreeform(input);
}

const MAX_REFERENCE_PATHS = 32;

const POSIX_PATH_TOKEN =
  /(?<![\w@+~.:\\/-])\/(?:[\w@+~.-]+\/)*[\w@+~.-]+\.[a-zA-Z][a-zA-Z\d]{0,11}(?![\w.])/g;
const WINDOWS_PATH_TOKEN =
  /(?<![\w@+~.:\\/-])[a-zA-Z]:[\\/](?:[\w@+~.-]+[\\/])*[\w@+~.-]+\.[a-zA-Z][a-zA-Z\d]{0,11}(?![\w.])/g;

function rememberPath(path: string, into: string[]) {
  const existing = into.indexOf(path);
  if (existing !== -1) into.splice(existing, 1);
  into.push(path);
  if (into.length > MAX_REFERENCE_PATHS) into.shift();
}

function pathsFromString(value: string, into: string[]) {
  for (const match of value.matchAll(POSIX_PATH_TOKEN)) rememberPath(match[0], into);
  for (const match of value.matchAll(WINDOWS_PATH_TOKEN)) rememberPath(match[0], into);
}

function pathsFromStructuredInput(input: unknown, into: string[]) {
  if (typeof input === "string") {
    pathsFromString(input, into);
    return;
  }
  if (Array.isArray(input)) {
    for (const value of input) pathsFromStructuredInput(value, into);
    return;
  }
  if (!isRecord(input)) return;
  for (const value of Object.values(input)) pathsFromStructuredInput(value, into);
}

export function toolCallReferencePaths(input: unknown): string[] {
  const paths: string[] = [];
  pathsFromStructuredInput(input, paths);
  return paths;
}

export function textReferencePaths(text: string): string[] {
  const paths: string[] = [];
  pathsFromString(text, paths);
  return paths;
}

const cwdByToolCall = new WeakMap<ToolCallItem, string | null>();
const pathsByToolCall = new WeakMap<ToolCallItem, readonly string[]>();

function cachedReferenceCwd(item: ToolCallItem): string | null {
  const cached = cwdByToolCall.get(item);
  if (cached !== undefined) return cached;
  const value = toolCallReferenceCwd(item.input);
  cwdByToolCall.set(item, value);
  return value;
}

function cachedReferencePaths(item: ToolCallItem): readonly string[] {
  const cached = pathsByToolCall.get(item);
  if (cached) return cached;
  const value = toolCallReferencePaths(item.input);
  pathsByToolCall.set(item, value);
  return value;
}

function neverRanRequestIds(
  orderedItems: readonly ChatViewItem[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const item of orderedItems) {
    if (item.kind !== "permission_request") continue;
    const { resolution } = item;
    if (resolution.state === "resolved") {
      const { decision } = resolution.decision;
      if (decision === "deny" || decision === "cancel") ids.add(item.request_id);
      continue;
    }
    ids.add(item.request_id);
  }
  return ids;
}

function ranAsGated(item: ToolCallItem, blocked: ReadonlySet<string>): boolean {
  return !item.approval_request_id || !blocked.has(item.approval_request_id);
}

export function assistantReferenceCwds(
  orderedItems: readonly ChatViewItem[],
  previous?: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const byMessageId = new Map<string, string>();
  const blocked = neverRanRequestIds(orderedItems);
  let turnCwd: string | null = null;

  for (const item of orderedItems) {
    if (item.kind === "user_message" && !item.inflight) {
      turnCwd = null;
      continue;
    }
    if (item.kind === "tool_call") {
      if (ranAsGated(item, blocked)) {
        turnCwd = cachedReferenceCwd(item) ?? turnCwd;
      }
      continue;
    }
    if (item.kind === "assistant_message" && turnCwd) {
      byMessageId.set(item.id, turnCwd);
      continue;
    }
    if (item.kind === "turn_ended") turnCwd = null;
  }

  if (previous && previous.size === byMessageId.size) {
    let identical = true;
    for (const [id, cwd] of byMessageId) {
      if (previous.get(id) !== cwd) {
        identical = false;
        break;
      }
    }
    if (identical) return previous;
  }
  return byMessageId;
}

export function assistantReferencePaths(
  orderedItems: readonly ChatViewItem[],
  previous?: ReadonlyMap<string, readonly string[]>,
): ReadonlyMap<string, readonly string[]> {
  const byMessageId = new Map<string, readonly string[]>();
  const blocked = neverRanRequestIds(orderedItems);
  let turnPaths: string[] = [];
  let allReused = true;

  for (const item of orderedItems) {
    if (
      (item.kind === "user_message" && !item.inflight) ||
      item.kind === "turn_ended"
    ) {
      turnPaths = [];
      continue;
    }
    if (item.kind === "tool_call") {
      if (!ranAsGated(item, blocked)) continue;
      for (const path of cachedReferencePaths(item)) {
        rememberPath(path, turnPaths);
      }
      continue;
    }
    if (item.kind === "assistant_message" && turnPaths.length > 0) {
      const prior = previous?.get(item.id);
      if (prior && sameStrings(prior, turnPaths)) {
        byMessageId.set(item.id, prior);
      } else {
        byMessageId.set(item.id, [...turnPaths]);
        allReused = false;
      }
    }
  }

  if (allReused && previous && previous.size === byMessageId.size) {
    return previous;
  }
  return byMessageId;
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
