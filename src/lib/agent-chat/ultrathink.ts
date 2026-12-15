export const ULTRATHINK_PROMPT_PREFIX = "Ultrathink:\n";

const ULTRATHINK_DETECTOR = /\bultrathink\b/i;

export function applyClaudePromptEffortPrefix(
  text: string,
  effort: string | null | undefined,
): string {
  const trimmed = text.trim();
  if (!trimmed) return trimmed;
  if (effort !== "ultrathink") return trimmed;
  if (trimmed.startsWith("Ultrathink:")) return trimmed;
  return `${ULTRATHINK_PROMPT_PREFIX}${trimmed}`;
}

export function isClaudeUltrathinkPrompt(
  text: string | null | undefined,
): boolean {
  return typeof text === "string" && ULTRATHINK_DETECTOR.test(text);
}

export function stripClaudeUltrathinkPrefix(text: string): string {
  return text.replace(/^Ultrathink:\s*/i, "");
}

export function hasUltrathinkInBodyText(
  text: string | null | undefined,
): boolean {
  if (typeof text !== "string") return false;
  return isClaudeUltrathinkPrompt(stripClaudeUltrathinkPrefix(text));
}
