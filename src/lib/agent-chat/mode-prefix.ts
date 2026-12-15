import { buildCommandRegistry, parseLeadingCommand } from "./command-tokens";

import type { ChatMode } from "@/stores/agent-chat-store";

import {
  applyClaudePromptEffortPrefix,
  stripClaudeUltrathinkPrefix,
} from "./ultrathink";

export const ASK_WRAPPER =
  "You are in ASK mode. Answer questions directly and concisely about the code, files, or concepts in question. Do not make any changes to code or files. Do not call ExitPlanMode — this is a conversational question, not a planning session.";

export const DEBUG_WRAPPER = `You are in DEBUG mode. To help diagnose this issue:
1. Add diagnostic log statements tagged with \`CODEMUX_DEBUG\` using the appropriate comment syntax for each language.
2. Make logs descriptive — include relevant variable values and execution context.
3. When the bug is resolved, the user will trigger cleanup. You don't need to remove logs manually until then.`;

export function applyModePrefix(text: string, mode: ChatMode): string {
  const trimmed = text.trim();
  if (!trimmed) return trimmed;
  if (mode === "ask") {
    if (trimmed.startsWith(ASK_WRAPPER)) return trimmed;
    return `${ASK_WRAPPER}\n\n${trimmed}`;
  }
  if (mode === "debug") {
    if (trimmed.startsWith(DEBUG_WRAPPER)) return trimmed;
    return `${DEBUG_WRAPPER}\n\n${trimmed}`;
  }
  return trimmed;
}

export function applySkillPrefix(text: string, skillBody: string | null | undefined): string {
  if (!skillBody) return text;
  const trimmedBody = skillBody.trim();
  if (!trimmedBody) return text;
  if (text.startsWith(trimmedBody)) return text;
  return `${trimmedBody}\n\n---\n\n${text}`;
}

export function applyAttachmentPrefix(
  text: string,
  attachmentBlock: string | null | undefined,
): string {
  if (!attachmentBlock) return text;
  const trimmedBlock = attachmentBlock.trim();
  if (!trimmedBlock) return text;
  if (text.startsWith(trimmedBlock)) return text;
  return `${trimmedBlock}\n\n---\n\n${text}`;
}

export function applyAllPrefixes(
  text: string,
  mode: ChatMode,
  effort: string | null | undefined,
  stagedSkillBody?: string | null,
  attachmentBlock?: string | null,
  providerCommands: readonly { name: string }[] = [],
): string {
  if (parseLeadingCommand(text, buildCommandRegistry([], providerCommands)) && !stagedSkillBody) {
    const context = attachmentBlock?.trim();
    return context ? `${text.trim()}\n\n${context}` : text.trim();
  }
  const base = effort === "ultrathink" ? stripClaudeUltrathinkPrefix(text) : text;
  const withAttachments = applyAttachmentPrefix(base, attachmentBlock);
  const withSkill = applySkillPrefix(withAttachments, stagedSkillBody);
  const withMode = applyModePrefix(withSkill, mode);
  return applyClaudePromptEffortPrefix(withMode, effort);
}
