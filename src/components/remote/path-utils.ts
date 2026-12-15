/**
 * Pure path helpers for the web remote path browser.
 *
 * The remote host may run any OS, so these never touch the browser's own
 * (POSIX) notion of paths — they operate on the raw host path strings that
 * `get_home_dir` / `list_directory` return, inferring the separator from
 * the string itself. Kept side-effect-free so the navigation logic is
 * unit-testable without a DOM.
 */

/** Infer the host path separator from a path string: backslash only when
 *  the string clearly looks like a Windows path (has `\`, no `/`), else the
 *  POSIX `/`. */
export function detectSeparator(path: string): "/" | "\\" {
  return path.includes("\\") && !path.includes("/") ? "\\" : "/";
}

export function isRootPath(path: string): boolean {
  const p = path.trim();
  if (p === "/" || p === "") return true;
  if (/^[a-zA-Z]:[\\/]?$/.test(p)) return true;
  return false;
}

function stripTrailingSep(path: string, sep: "/" | "\\"): string {
  if (path.length > 1 && path.endsWith(sep)) {
    return path.slice(0, -1);
  }
  return path;
}

export function parentPath(path: string): string {
  const sep = detectSeparator(path);
  const trimmedWs = path.trim();
  if (isRootPath(trimmedWs)) return trimmedWs;

  const trimmed = stripTrailingSep(trimmedWs, sep);
  const idx = trimmed.lastIndexOf(sep);
  if (idx < 0) return trimmed;
  if (idx === 0) return sep;

  const parent = trimmed.slice(0, idx);
  if (/^[a-zA-Z]:$/.test(parent)) return parent + sep;
  return parent;
}

export interface Breadcrumb {
  name: string;
  path: string;
}

export function pathBreadcrumbs(path: string): Breadcrumb[] {
  const sep = detectSeparator(path);
  const trimmed = stripTrailingSep(path.trim(), sep);

  if (trimmed === "" || trimmed === sep) {
    return [{ name: sep, path: sep }];
  }

  const driveMatch = /^([a-zA-Z]:)(.*)$/.exec(trimmed);
  if (driveMatch && sep === "\\") {
    const drive = driveMatch[1];
    const rest = driveMatch[2].replace(/^\\+/, "");
    const crumbs: Breadcrumb[] = [{ name: drive, path: drive + sep }];
    let acc = drive;
    for (const part of rest.split("\\").filter(Boolean)) {
      acc = `${acc}${sep}${part}`;
      crumbs.push({ name: part, path: acc });
    }
    return crumbs;
  }

  const crumbs: Breadcrumb[] = [{ name: sep, path: sep }];
  let acc = "";
  for (const part of trimmed.split(sep).filter(Boolean)) {
    acc = `${acc}${sep}${part}`;
    crumbs.push({ name: part, path: acc });
  }
  return crumbs;
}
