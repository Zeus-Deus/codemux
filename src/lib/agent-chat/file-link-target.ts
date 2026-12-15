import { basename } from "@/lib/path";
import type { ChatFileLinkMeta } from "./file-links";

function dirname(path: string): string | null {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return cut > 0 ? path.slice(0, cut) : null;
}

function isBareName(meta: ChatFileLinkMeta): boolean {
  return !/[\\/]/.test(meta.displayPath);
}

export async function resolveExistingFileTarget(
  meta: ChatFileLinkMeta,
  referencePaths: readonly string[],
  exists: (path: string) => Promise<boolean>,
): Promise<string | null> {
  try {
    if (await exists(meta.filePath)) return meta.filePath;
  } catch {
    return meta.filePath;
  }

  const probe = async (path: string): Promise<boolean> => {
    try {
      return await exists(path);
    } catch {
      return false;
    }
  };

  if (
    meta.workspacePath &&
    meta.workspacePath !== meta.filePath &&
    (await probe(meta.workspacePath))
  ) {
    return meta.workspacePath;
  }

  for (let index = referencePaths.length - 1; index >= 0; index -= 1) {
    const candidate = referencePaths[index];
    if (candidate === meta.filePath) continue;
    if (basename(candidate) !== meta.basename) continue;
    if (await probe(candidate)) return candidate;
  }

  if (!isBareName(meta)) return null;
  const tried = new Set<string>();
  for (let index = referencePaths.length - 1; index >= 0; index -= 1) {
    const directory = dirname(referencePaths[index]);
    if (!directory || tried.has(directory)) continue;
    tried.add(directory);
    const separator = directory.includes("\\") ? "\\" : "/";
    const sibling = `${directory}${separator}${meta.basename}`;
    if (sibling === meta.filePath) continue;
    if (await probe(sibling)) return sibling;
  }
  return null;
}
