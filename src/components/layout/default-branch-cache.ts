import { useEffect, useState } from "react";
import { getDefaultBranch } from "@/tauri/commands";

export const _defaultBranchCache = new Map<string, string | null>();
export const _defaultBranchInFlight = new Map<string, Promise<string | null>>();

// Triggers a re-render on any subscribed row when `_defaultBranchCache` is
// updated for a new project_root. Keeps the cache logic decoupled from
// React rerender semantics without pulling in a zustand slice.
const defaultBranchListeners = new Set<() => void>();
function notifyDefaultBranchListeners() {
  for (const cb of defaultBranchListeners) cb();
}

export function useDefaultBranch(
  projectRoot: string | null | undefined,
): string | null {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!projectRoot) return;
    let mounted = true;
    const cb = () => {
      if (mounted) setTick((n) => n + 1);
    };
    defaultBranchListeners.add(cb);

    if (
      !_defaultBranchCache.has(projectRoot) &&
      !_defaultBranchInFlight.has(projectRoot)
    ) {
      const promise = getDefaultBranch(projectRoot)
        .then((branch) => branch || null)
        .catch(() => null)
        .then((result) => {
          _defaultBranchCache.set(projectRoot, result);
          _defaultBranchInFlight.delete(projectRoot);
          notifyDefaultBranchListeners();
          return result;
        });
      _defaultBranchInFlight.set(projectRoot, promise);
    }

    return () => {
      mounted = false;
      defaultBranchListeners.delete(cb);
    };
  }, [projectRoot]);

  if (!projectRoot) return null;
  return _defaultBranchCache.get(projectRoot) ?? null;
}
