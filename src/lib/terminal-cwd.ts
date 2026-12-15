const MAX_TAIL_SEGMENTS = 2;

export interface CwdHint {
  label: string;
  full: string;
}

function normalize(path: string): string {
  const slashed = path.replace(/\\/g, "/");
  const trimmed = slashed.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

function isUnder(child: string, parent: string): boolean {
  if (child === parent) return true;
  const prefix = parent === "/" ? "/" : `${parent}/`;
  return child.startsWith(prefix);
}

function trimTail(relative: string, prefix: string): string {
  const parts = relative.split("/").filter(Boolean);
  const elided = parts.length > MAX_TAIL_SEGMENTS;
  const tail = parts.slice(-MAX_TAIL_SEGMENTS).join("/");
  if (!prefix) return elided ? `…/${tail}` : tail;
  return elided ? `${prefix}/…/${tail}` : `${prefix}/${tail}`;
}

/**
 * Build the header hint for a terminal session.
 *
 * @param cwd            The session's live working directory, or null when
 *                       it isn't known yet (no OSC 7 emitted and the
 *                       `/proc` poll hasn't answered).
 * @param workspaceRoot  The owning workspace's cwd — the "home base" the
 *                       label is measured against.
 * @param homeDir        `$HOME`, used to contract out-of-workspace paths
 *                       to `~`. Null until the app hydrates it.
 * @returns The hint, or null when there is nothing worth showing.
 */
export function formatCwdHint(
  cwd: string | null | undefined,
  workspaceRoot: string | null | undefined,
  homeDir: string | null | undefined,
): CwdHint | null {
  if (!cwd) return null;

  const full = cwd.replace(/\\/g, "/");
  const path = normalize(cwd);
  const root = workspaceRoot ? normalize(workspaceRoot) : null;
  const home = homeDir ? normalize(homeDir) : null;

  if (root && path === root) return null;

  if (root && isUnder(path, root)) {
    const relative = root === "/" ? path.slice(1) : path.slice(root.length + 1);
    return { label: trimTail(relative, ""), full };
  }

  if (home && path === home) return { label: "~", full };
  if (home && isUnder(path, home)) {
    const relative = path.slice(home.length + 1);
    return { label: trimTail(relative, "~"), full };
  }

  const parts = path.split("/").filter(Boolean);
  if (parts.length <= MAX_TAIL_SEGMENTS) return { label: path, full };
  return { label: trimTail(path, ""), full };
}
