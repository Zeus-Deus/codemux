/**
 * Pure search/ranking model behind the command palette.
 *
 * Kept out of the component so the matching rules — which are the part that
 * actually decides whether the palette feels good — are unit-testable without
 * mounting cmdk, Radix, or the Tauri stores.
 */

import { fuzzyScore } from "@/lib/fuzzy";
import { statusRank } from "@/lib/pane-status";
import type { ActivePaneStatus } from "@/tauri/types";

export const COMMAND_MODE_PREFIX = ">";

export const PR_MODE_PREFIX = "pr ";

export type PaletteMode = "all" | "commands" | "prs";

export interface PaletteQuery {
  raw: string;
  mode: PaletteMode;
  needle: string;
  pathMode: boolean;
}

export function parsePaletteQuery(raw: string): PaletteQuery {
  const leading = raw.trimStart();
  const commandMode = leading.startsWith(COMMAND_MODE_PREFIX);
  const prMode =
    !commandMode && leading.toLowerCase().startsWith(PR_MODE_PREFIX);
  const body = commandMode
    ? leading.slice(COMMAND_MODE_PREFIX.length)
    : prMode
      ? leading.slice(PR_MODE_PREFIX.length)
      : raw;
  const needle = body.trim();
  return {
    raw,
    mode: commandMode ? "commands" : prMode ? "prs" : "all",
    needle,
    pathMode: !prMode && needle.includes("/"),
  };
}

export interface PalettePr {
  number: number;
  title: string;
  repo?: string | null;
  author?: string | null;
}

export function prSearchText(pr: PalettePr): string {
  return [`#${pr.number}`, `!${pr.number}`, pr.title, pr.repo ?? "", pr.author ?? ""]
    .join(" ")
    .trim();
}

export function rankPalettePrs<T extends PalettePr>(
  items: readonly T[],
  needle: string,
): T[] {
  if (needle === "") return [...items];
  const digitsOnly = /^\d+$/.test(needle);
  const scored: { item: T; score: number }[] = [];
  for (const item of items) {
    let score: number | null = null;
    if (digitsOnly) {
      const number = String(item.number);
      if (number === needle) score = 1_000_000;
      else if (number.startsWith(needle)) score = 500_000;
      else if (number.includes(needle)) score = 250_000;
    }
    if (score === null) score = fuzzyScore(prSearchText(item), needle);
    if (score !== null) scored.push({ item, score });
  }
  return scored.sort((a, b) => b.score - a.score).map((entry) => entry.item);
}

export function rankByQuery<T>(
  items: readonly T[],
  query: PaletteQuery,
  nameText: (item: T) => string,
  pathText: (item: T) => string,
): T[] {
  if (query.needle === "") return [...items];
  const haystack = query.pathMode ? pathText : nameText;
  const scored: { item: T; score: number }[] = [];
  for (const item of items) {
    const score = fuzzyScore(haystack(item), query.needle);
    if (score !== null) scored.push({ item, score });
  }
  return scored.sort((a, b) => b.score - a.score).map((entry) => entry.item);
}

export function workspaceSearchText(workspace: {
  title: string;
  git_branch: string | null;
}): string {
  return [workspace.title, workspace.git_branch].filter(Boolean).join(" ");
}

export function workspacePathText(workspace: {
  project_root: string | null;
  worktree_path?: string | null;
  cwd: string;
}): string {
  const paths = [workspace.project_root, workspace.worktree_path, workspace.cwd]
    .filter((p): p is string => !!p);
  return [...new Set(paths)].join(" ");
}

export function workspaceRowBranch(
  workspace: { title: string; git_branch: string | null },
): string | null {
  const branch = workspace.git_branch;
  if (!branch) return null;
  const leaf = branch.slice(branch.lastIndexOf("/") + 1).toLowerCase();
  const title = workspace.title.toLowerCase();
  if (title === branch.toLowerCase() || title === leaf) return null;
  return branch;
}

export interface WorkspaceOrder {
  status: ActivePaneStatus | null;
  activityAt: number | undefined;
  parked: boolean;
}

export function compareWorkspaceOrder(a: WorkspaceOrder, b: WorkspaceOrder): number {
  if (a.parked !== b.parked) return a.parked ? 1 : -1;
  const rank = statusRank(b.status) - statusRank(a.status);
  if (rank !== 0) return rank;
  return (b.activityAt ?? 0) - (a.activityAt ?? 0);
}

export function commandSearchText(command: {
  label: string;
  keywords?: string;
}): string {
  return command.keywords ? `${command.label} ${command.keywords}` : command.label;
}

export const THEME_KEYWORDS = "theme colors palette appearance";

export function rankThemeGroup<T>(
  items: readonly T[],
  query: PaletteQuery,
  nameText: (item: T) => string,
): T[] {
  if (query.needle === "") return [];
  const byName = rankByQuery(items, query, nameText, nameText);
  if (byName.length > 0) return byName;
  return fuzzyScore(THEME_KEYWORDS, query.needle) === null ? [] : [...items];
}

export const THEME_ROW_PREFIX = "theme:";

export function themeRowValue(themeId: string): string {
  return `${THEME_ROW_PREFIX}${themeId}`;
}

export function previewedThemeId(selectedValue: string): string | null {
  if (!selectedValue.startsWith(THEME_ROW_PREFIX)) return null;
  const id = selectedValue.slice(THEME_ROW_PREFIX.length);
  return id === "" ? null : id;
}

export function groupCountLabel(shown: number, total: number): string {
  return shown < total ? `${shown} of ${total}` : `${total}`;
}

export function resultCountLabel(count: number): string {
  return count === 1 ? "1 result" : `${count} results`;
}

export function demoteCurrentWorkspace<T extends { key: string; parked: boolean }>(
  rows: readonly T[],
  currentKey: string | null,
  visible = Infinity,
): T[] {
  const index = currentKey === null ? -1 : rows.findIndex((row) => row.key === currentKey);
  if (index === -1 || rows[index]!.parked) return [...rows];
  const rest = rows.filter((_, i) => i !== index);
  const firstParked = rest.findIndex((row) => row.parked);
  const at = Math.min(firstParked === -1 ? rest.length : firstParked, Math.max(0, visible - 1));
  return [...rest.slice(0, at), rows[index]!, ...rest.slice(at)];
}

export const RECENT_COMMAND_LIMIT = 5;

export function pushRecentCommand(recent: readonly string[], id: string): string[] {
  return [id, ...recent.filter((entry) => entry !== id)].slice(0, RECENT_COMMAND_LIMIT);
}

export type PrModeEmptyState =
  | { kind: "loading" }
  | { kind: "rate-limited"; until: number }
  | { kind: "unreachable" }
  | { kind: "none" }
  | { kind: "no-match" };

export function prModeEmptyState(input: {
  needle: string;
  rowCount: number;
  isLoading: boolean;
  allRootsFailed: boolean;
  rateLimitedUntil: number;
}): PrModeEmptyState {
  if (input.rowCount === 0) {
    if (input.isLoading) return { kind: "loading" };
    if (input.rateLimitedUntil > 0) return { kind: "rate-limited", until: input.rateLimitedUntil };
    if (input.allRootsFailed) return { kind: "unreachable" };
  }
  return input.needle === "" ? { kind: "none" } : { kind: "no-match" };
}
