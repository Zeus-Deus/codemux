// forkSession — copy a Claude session into a new, persistent session for a
// chat fork (`fork-session`).
//
// The agent SDK's own `forkSession` does the copy (fresh message uuids, the
// source file untouched); `upToMessageId` cuts it at an earlier turn. Codemux
// addresses that turn by its user prompt, so the cut is found here by lining
// the chat's prompts up with the session's (see `findCut`); the fork keeps
// everything before the first prompt it leaves out. A cut that can't be
// placed with certainty refuses the fork rather than cutting elsewhere.
//
// The SDK writes the fork next to the source transcript. Claude only
// resumes a session from the project directory of the folder it runs in,
// so a fork that will run in another folder (a new worktree) is moved
// there.

import {
  forkSession as sdkForkSession,
  getSessionMessages as sdkGetSessionMessages,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { copyFile, mkdir, readFile, readdir, realpath, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { logger } from "./logger.ts";

/** Every user prompt the chat holds, as typed (Codemux keeps the text
 *  before skills and attachments expand it), and the position of the first
 *  one the fork leaves out. */
export interface ForkCut {
  prompts: string[];
  cutIndex: number;
}

export interface ForkSessionInput {
  sessionId: string;
  /** Folder of the source chat: where its transcript is found. */
  dir: string;
  /** Folder the fork will run in. */
  targetDir: string;
  /** Omitted: fork the whole session. */
  cut?: ForkCut;
}

/** SDK and filesystem seams, swapped in tests. */
export interface ForkSessionDeps {
  forkSession: typeof sdkForkSession;
  getSessionMessages: typeof sdkGetSessionMessages;
  configDir: () => string;
}

const defaultDeps: ForkSessionDeps = {
  forkSession: sdkForkSession,
  getSessionMessages: sdkGetSessionMessages,
  configDir: () =>
    (process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude")).normalize("NFC"),
};

export async function forkClaudeSession(
  input: ForkSessionInput,
  deps: ForkSessionDeps = defaultDeps,
): Promise<{ sessionId: string }> {
  let upToMessageId: string | undefined;
  if (input.cut) {
    const messages = await deps.getSessionMessages(input.sessionId, { dir: input.dir });
    const synthetic = await syntheticUserMessages(deps.configDir(), input.sessionId);
    upToMessageId = findCut(messages, input.cut, synthetic);
  }
  const { sessionId } = await deps.forkSession(input.sessionId, {
    dir: input.dir,
    ...(upToMessageId ? { upToMessageId } : {}),
  });
  if (input.targetDir !== input.dir) {
    await moveToProject(deps.configDir(), sessionId, input.targetDir);
  }
  return { sessionId };
}

/** Rewind uses the UUID that Codemux assigned to the prompt at dispatch.
 * The SDK forks inclusively, so the prompt's parent is the last kept entry,
 * including when it is a transcript-only attachment or tool result. */
export async function rewindClaudeSession(
  input: { sessionId: string; dir: string; promptId: string },
  deps: ForkSessionDeps = defaultDeps,
): Promise<{ sessionId: string | null; promptIds: Record<string, string> }> {
  const { sessionId, dir, promptId } = input;
  const messages = await deps.getSessionMessages(sessionId, { dir, includeSystemMessages: true });
  const targetIndex = messages.findIndex((message) => message.type === "user" && message.uuid === promptId);
  if (targetIndex < 0) throw new Error(NOT_FOUND);

  if (targetIndex === 0) return { sessionId: null, promptIds: {} };

  const configDir = deps.configDir();
  const sourcePath = await findSessionFile(configDir, sessionId);
  if (!sourcePath) throw new Error(NOT_FOUND);
  const entries = await transcriptEntries(sourcePath);
  const target = entries.find((entry) => entry.uuid === promptId && entry.type === "user");
  if (typeof target?.parentUuid !== "string") throw new Error(NOT_FOUND);

  const fork = await deps.forkSession(sessionId, { dir, upToMessageId: target.parentUuid });
  const forkPath = await findSessionFile(configDir, fork.sessionId);
  if (!forkPath) throw new Error(NOT_FOUND);
  try {
    const kept = await transcriptEntries(forkPath);
    const origins = new Map<string, Record<string, unknown>>();
    for (const entry of kept) {
      const origin = transcriptObject(entry.forkedFrom);
      if (origin?.sessionId === sessionId && typeof origin.messageUuid === "string") {
        origins.set(origin.messageUuid, entry);
      }
    }
    const lastKept = messages[targetIndex - 1];
    if (origins.has(promptId) || !lastKept || !origins.has(lastKept.uuid)) {
      throw new Error("Claude did not preserve the expected history at the rewind point.");
    }
    const promptIds = Object.fromEntries([...origins].flatMap(([original, entry]) =>
      entry.type === "user" && typeof entry.uuid === "string" ? [[original, entry.uuid]] : [],
    ));
    return { sessionId: fork.sessionId, promptIds };
  } catch (error) {
    await unlink(forkPath).catch((err) => {
      logger.warn("Could not remove the failed rewind transcript", {
        sessionId: fork.sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
    throw error;
  }
}

function transcriptObject(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

async function transcriptEntries(path: string): Promise<Record<string, unknown>[]> {
  return (await readFile(path, "utf8")).split("\n").flatMap((line) => {
    try {
      const entry = transcriptObject(JSON.parse(line));
      return entry ? [entry] : [];
    } catch {
      // The CLI can still be flushing an unrelated trailing entry.
      return [];
    }
  });
}

/** A user message that is a prompt: typed text or images, not a tool
 *  result, not the CLI's own "[Request interrupted by user]" marker, and not
 *  the output a local slash command echoes back. */
function promptText(message: SessionMessage): string | null {
  if (message.type !== "user") return null;
  const content = (message.message as { content?: unknown } | null)?.content;
  let text: string;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const blocks = content as Array<{ type?: unknown; text?: unknown }>;
    if (blocks.some((block) => block?.type === "tool_result")) return null;
    text = blocks
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text as string)
      .join("\n");
  } else {
    return null;
  }
  if (/^\s*(\[Request interrupted by user|<local-command-)/.test(text)) return null;
  return text;
}

const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

/** A typed prompt Claude received verbatim: no skill command or mention
 *  token for Codemux to have expanded. Only these can confirm a match. */
const checkable = (typed: string) => typed !== "" && !typed.startsWith("/") && !/(^|\s)@\S/.test(typed);

const NOT_FOUND = "fork_point_not_found: that turn isn't in this Claude session";

/**
 * The uuid of the last message the fork keeps: the one just before the
 * first prompt it leaves out.
 *
 * Claude's session holds the chat's most recent prompts; an older prefix
 * can be missing (sent to another provider before a handoff, or before a
 * stale session restarted fresh), so the two lists line up from the end.
 * Every prompt that can be checked must then be contained in the one it
 * lines up with (Codemux may wrap a prompt with attached context); any
 * mismatch means the lists don't line up, and the fork is refused.
 * `synthetic` holds user messages the CLI wrote itself (compaction
 * summaries, meta notes), which are not prompts.
 */
export function findCut(
  messages: SessionMessage[],
  cut: ForkCut,
  synthetic: ReadonlySet<string> = new Set(),
): string {
  const prompts = messages.flatMap((message, index) => {
    const text = synthetic.has(message.uuid) ? null : promptText(message);
    return text === null ? [] : [{ index, text: normalize(text) }];
  });
  const offset = cut.prompts.length - prompts.length;
  const target = prompts[cut.cutIndex - offset];
  if (offset < 0 || !target) throw new Error(NOT_FOUND);
  prompts.forEach((prompt, i) => {
    const typed = normalize(cut.prompts[i + offset] ?? "");
    if (checkable(typed) && !prompt.text.includes(typed)) throw new Error(NOT_FOUND);
  });
  const kept = messages[target.index - 1];
  if (!kept) throw new Error(NOT_FOUND);
  return kept.uuid;
}

/** Claude's project directory name for a folder, as the CLI derives it:
 *  every non-alphanumeric character becomes `-`, and long paths keep a
 *  200-character prefix plus a hash. */
export function projectDirName(path: string): string {
  const name = path.replace(/[^a-zA-Z0-9]/g, "-");
  if (name.length <= 200) return name;
  let hash = 0;
  for (let i = 0; i < path.length; i++) hash = ((hash << 5) - hash + path.charCodeAt(i)) | 0;
  return `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

/** The session's transcript file, in whichever project folder holds it. */
async function findSessionFile(configDir: string, sessionId: string): Promise<string | undefined> {
  const projects = join(configDir, "projects");
  const file = `${sessionId}.jsonl`;
  for (const entry of await readdir(projects, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(projects, entry.name);
    if ((await readdir(dir)).includes(file)) return join(dir, file);
  }
  return undefined;
}

/** Uuids of the user messages the CLI wrote itself. `getSessionMessages`
 *  drops the flags that mark them, so they are read from the transcript. */
export async function syntheticUserMessages(configDir: string, sessionId: string): Promise<Set<string>> {
  const synthetic = new Set<string>();
  const path = await findSessionFile(configDir, sessionId).catch(() => undefined);
  if (!path) return synthetic;
  for (const line of (await readFile(path, "utf8")).split("\n")) {
    if (!line.includes('"isCompactSummary"') && !line.includes('"isMeta"')) continue;
    try {
      const entry = JSON.parse(line) as { uuid?: unknown; isCompactSummary?: unknown; isMeta?: unknown };
      if (typeof entry.uuid === "string" && (entry.isCompactSummary === true || entry.isMeta === true)) {
        synthetic.add(entry.uuid);
      }
    } catch {
      // A torn last line while the CLI writes; it can't be a prompt we cut at.
    }
  }
  return synthetic;
}

async function moveToProject(configDir: string, sessionId: string, targetDir: string) {
  const projects = join(configDir, "projects");
  let target: string;
  try {
    target = (await realpath(targetDir)).normalize("NFC");
  } catch {
    target = targetDir.normalize("NFC");
  }
  const destinationDir = join(projects, projectDirName(target));
  const file = `${sessionId}.jsonl`;
  const found = await findSessionFile(configDir, sessionId);
  if (!found) throw new Error(`the forked session ${sessionId} wasn't written`);
  const source = dirname(found);
  if (source === destinationDir) return;
  await mkdir(destinationDir, { recursive: true });
  try {
    await rename(join(source, file), join(destinationDir, file));
  } catch {
    await copyFile(join(source, file), join(destinationDir, file));
    await unlink(join(source, file));
  }
}
