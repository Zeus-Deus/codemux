export const RESTART_RESUME_PREFIX = "[Resumed automatically after an app restart";

export function isRestartResumeText(text: string): boolean {
  return text.startsWith(RESTART_RESUME_PREFIX);
}
