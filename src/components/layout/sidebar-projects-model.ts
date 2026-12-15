import type { ProjectGroup } from "@/stores/app-store";
import type { WorkspaceSnapshot } from "@/tauri/types";

export interface ProjectsRow {
  workspace: WorkspaceSnapshot;
  children: ProjectsRow[];
}

export interface ProjectsSection {
  name: string;
  path: string;
  rows: ProjectsRow[];
  parked: WorkspaceSnapshot[];
  liveCount: number;
  lastActiveAt: number | null;
}

export interface ShelfEntry {
  workspace: WorkspaceSnapshot;
  sectionName: string;
  sectionPath: string;
}

export interface ProjectsModel {
  chats: ProjectsSection | null;
  projects: ProjectsSection[];
  quietProjects: ProjectsSection[];
  shelf: ShelfEntry[];
}

export const RECENT_PROJECT_MS = 3 * 24 * 60 * 60 * 1000;

/** Whether a workspace is a plain chat rather than work inside a project.
 *
 *  Uses the same identity the rest of the sidebar groups by
 *  (`project_root || cwd`): anything rooted at the home directory is the
 *  "Home" group everywhere else, and a Home-type workspace is always a chat.
 *  A workspace with no project root that is not a git checkout is a chat
 *  opened in a loose folder. A non-git folder that *was* opened as a project
 *  (`project_root` set) stays a project — the user chose to treat it as one. */
export function isChatWorkspace(
  ws: WorkspaceSnapshot,
  homeDir: string | null,
): boolean {
  if (ws.workspace_type === "home") return true;
  const root = ws.project_root || ws.cwd;
  if (homeDir !== null && root === homeDir) return true;
  return !ws.project_root && ws.is_git === false;
}

export function nestRows(ordered: readonly WorkspaceSnapshot[]): ProjectsRow[] {
  const byId = new Map<string, WorkspaceSnapshot>();
  for (const ws of ordered) byId.set(ws.workspace_id, ws);

  const parentOf = new Map<string, string>();
  for (const ws of ordered) {
    const parentId = ws.parent_workspace_id;
    if (!parentId || parentId === ws.workspace_id || !byId.has(parentId)) {
      continue;
    }
    const seen = new Set<string>([ws.workspace_id]);
    let cursor: string | null | undefined = parentId;
    let cycle = false;
    while (cursor) {
      if (seen.has(cursor)) {
        cycle = true;
        break;
      }
      seen.add(cursor);
      const next: string | null | undefined =
        byId.get(cursor)?.parent_workspace_id;
      cursor = next && byId.has(next) ? next : null;
    }
    if (!cycle) parentOf.set(ws.workspace_id, parentId);
  }

  const nodes = new Map<string, ProjectsRow>();
  for (const ws of ordered) {
    nodes.set(ws.workspace_id, { workspace: ws, children: [] });
  }
  const roots: ProjectsRow[] = [];
  for (const ws of ordered) {
    const node = nodes.get(ws.workspace_id)!;
    const parentId = parentOf.get(ws.workspace_id);
    if (parentId) nodes.get(parentId)!.children.push(node);
    else roots.push(node);
  }
  return roots;
}

function countRows(rows: readonly ProjectsRow[]): number {
  let n = 0;
  for (const row of rows) n += 1 + countRows(row.children);
  return n;
}

export function buildProjectsModel(input: {
  projectGroups: readonly ProjectGroup[];
  homeDir: string | null;
  storedIndex: ReadonlyMap<string, number>;
  parkedIds: ReadonlySet<string>;
  liveOverride?: ReadonlySet<string>;
  filter: string | null;
  parkedAt?: ReadonlyMap<string, number>;
  activeWorkspaceId?: string;
  forcePaths?: ReadonlySet<string>;
  quietAfterMs?: number | null;
  emptyProjects?: readonly { name: string; path: string }[];
  now: number;
}): ProjectsModel {
  const { projectGroups, homeDir, storedIndex, parkedIds, filter, now } = input;
  const liveOverride = input.liveOverride ?? new Set<string>();
  const parkedAt = input.parkedAt ?? new Map<string, number>();
  const forcePaths = input.forcePaths ?? new Set<string>();
  const quietAfterMs = input.quietAfterMs === undefined ? RECENT_PROJECT_MS : input.quietAfterMs;
  const newestFirst = (a: WorkspaceSnapshot, b: WorkspaceSnapshot) =>
    (storedIndex.get(b.workspace_id) ?? 0) -
    (storedIndex.get(a.workspace_id) ?? 0);

  const isParked = (ws: WorkspaceSnapshot) =>
    ws.pinned_at == null &&
    parkedIds.has(ws.workspace_id) &&
    !liveOverride.has(ws.workspace_id);

  const section = (
    name: string,
    path: string,
    workspaces: WorkspaceSnapshot[],
  ): ProjectsSection => {
    const live: WorkspaceSnapshot[] = [];
    const parked: WorkspaceSnapshot[] = [];
    for (const ws of [...workspaces].sort(newestFirst)) {
      (isParked(ws) ? parked : live).push(ws);
    }
    const rows = nestRows(live);
    let lastActiveAt: number | null = null;
    for (const ws of workspaces) {
      for (const at of [ws.last_active_at, ws.last_visited_at]) {
        if (at != null && (lastActiveAt === null || at > lastActiveAt)) {
          lastActiveAt = at;
        }
      }
    }
    return { name, path, rows, parked, liveCount: countRows(rows), lastActiveAt };
  };

  const holdsActive = (s: ProjectsSection) =>
    input.activeWorkspaceId !== undefined &&
    s.parked.some((ws) => ws.workspace_id === input.activeWorkspaceId);

  const shelf: ShelfEntry[] = [];
  const shelve = (s: ProjectsSection) => {
    for (const ws of s.parked) {
      shelf.push({ workspace: ws, sectionName: s.name, sectionPath: s.path });
    }
  };

  const chatWorkspaces: WorkspaceSnapshot[] = [];
  const projects: ProjectsSection[] = [];
  const quietProjects: ProjectsSection[] = [];
  for (const group of projectGroups) {
    if (filter !== null && group.projectPath !== filter) continue;
    const own: WorkspaceSnapshot[] = [];
    for (const ws of group.workspaces) {
      if (isChatWorkspace(ws, homeDir)) chatWorkspaces.push(ws);
      else own.push(ws);
    }
    if (own.length === 0) continue;
    const s = section(group.projectName, group.projectPath, own);
    shelve(s);
    const shown =
      filter !== null ||
      s.rows.length > 0 ||
      holdsActive(s) ||
      forcePaths.has(s.path) ||
      quietAfterMs === null ||
      (s.lastActiveAt !== null && now - s.lastActiveAt < quietAfterMs);
    (shown ? projects : quietProjects).push(s);
  }
  if (filter === null) {
    const grouped = new Set(projectGroups.map((group) => group.projectPath));
    for (const empty of input.emptyProjects ?? []) {
      if (grouped.has(empty.path) || empty.path === homeDir) continue;
      const s = section(empty.name, empty.path, []);
      (quietAfterMs === null || forcePaths.has(s.path) ? projects : quietProjects).push(s);
    }
  }

  let chats: ProjectsSection | null = null;
  if (chatWorkspaces.length > 0) {
    const s = section("Chats", homeDir ?? "", chatWorkspaces);
    shelve(s);
    if (s.rows.length > 0 || holdsActive(s)) chats = s;
  }

  shelf.sort(
    (a, b) =>
      (parkedAt.get(b.workspace.workspace_id) ?? 0) -
      (parkedAt.get(a.workspace.workspace_id) ?? 0),
  );

  return { chats, projects, quietProjects, shelf };
}

export function groupShelf(
  shelf: readonly ShelfEntry[],
  limit: number,
  keepId?: string,
): { name: string; path: string; workspaces: WorkspaceSnapshot[] }[] {
  const visible = shelf.slice(0, limit);
  const kept = shelf
    .slice(limit)
    .find((e) => e.workspace.workspace_id === keepId);
  if (kept) visible.push(kept);
  const groups = new Map<
    string,
    { name: string; path: string; workspaces: WorkspaceSnapshot[] }
  >();
  for (const e of visible) {
    let g = groups.get(e.sectionPath);
    if (!g) {
      g = { name: e.sectionName, path: e.sectionPath, workspaces: [] };
      groups.set(e.sectionPath, g);
    }
    g.workspaces.push(e.workspace);
  }
  return [...groups.values()];
}

export function visibleLiveIds(
  model: ProjectsModel,
  folded: Readonly<Record<string, true>>,
): string[] {
  const out: string[] = [];
  const walk = (rows: readonly ProjectsRow[]) => {
    for (const row of rows) {
      out.push(row.workspace.workspace_id);
      walk(row.children);
    }
  };
  if (model.chats) walk(model.chats.rows);
  for (const project of model.projects) {
    if (!folded[project.path]) walk(project.rows);
  }
  return out;
}
