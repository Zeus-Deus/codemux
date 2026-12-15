export function defaultProjectsLocation(homeDir: string | null): string {
  return homeDir ? joinPath(homeDir, "Projects") : "~/Projects";
}

export function joinPath(base: string, name: string): string {
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base.replace(/[\\/]+$/, "")}${sep}${name}`;
}

export function projectNameError(name: string): string | null {
  if (!name.trim()) return "Enter a name for the project folder.";
  if (name === "." || name === ".." || /[\\/]/.test(name)) {
    return "Use a single folder name, without slashes.";
  }
  return null;
}

const GITHUB_SHORTHAND = /^[A-Za-z0-9][A-Za-z0-9-]*\/[\w-][\w.-]*$/;
const GITHUB_HOST_PATH = /^github\.com\/([A-Za-z0-9][A-Za-z0-9-]*\/[\w-][\w.-]*)$/i;

/**
 * Turn what the user typed into the address handed to `git clone`, or null
 * when nothing was typed. Only GitHub `owner/repo` shorthand and a
 * scheme-less `github.com/owner/repo` are rewritten; every other address
 * (other hosts, SSH host aliases, local paths, `file://`, `insteadOf`
 * prefixes such as `corp.example/team/repo`) goes to git unchanged and git
 * says whether it is a repository.
 */
export function normalizeCloneUrl(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  const repo = GITHUB_SHORTHAND.test(value) ? value : GITHUB_HOST_PATH.exec(value)?.[1];
  if (repo) return `https://github.com/${repo.replace(/\.git$/i, "")}.git`;
  return value;
}

export function cloneFolderName(input: string): string {
  const last = input
    .trim()
    .replace(/[\\/]+$/, "")
    .replace(/\.git$/i, "")
    .split(/[/:\\]/)
    .pop();
  return (last ?? "").replace(/[^\w.-]/g, "");
}
