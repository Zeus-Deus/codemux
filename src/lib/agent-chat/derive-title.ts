import { basename } from "@/lib/path";

const MAX_TITLE = 40;
const WORD_BOUNDARY_LOOKBACK = 15;

export function deriveTitleFromFirstMessage(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;

  if (trimmed.length <= MAX_TITLE) return trimmed;

  const hardCut = trimmed.slice(0, MAX_TITLE);
  const lastSpace = hardCut.lastIndexOf(" ");
  if (lastSpace >= MAX_TITLE - WORD_BOUNDARY_LOOKBACK) {
    return hardCut.slice(0, lastSpace).trimEnd();
  }

  return hardCut.trimEnd() + "…";
}

export function isDefaultWorkspaceTitle(
  title: string | null | undefined,
  dirPath?: string | null,
  branch?: string | null,
): boolean {
  const trimmed = title?.trim();
  if (!trimmed) return true;
  if (/^Workspace \d+$/.test(trimmed)) return true;
  if (branch && trimmed === branch) return true;
  if (!dirPath) return false;
  return trimmed === basename(dirPath);
}
