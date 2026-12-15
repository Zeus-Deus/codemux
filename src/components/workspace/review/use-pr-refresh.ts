import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { refreshGithubReadCache } from "@/tauri/commands";
import { toast } from "@/lib/toast";

export function usePrRefresh(path: string, scope: string, invalidate: () => Promise<unknown>) {
  const visit = useMemo(() => ({ pending: null as Promise<void> | null }), [path, scope]);
  const currentVisit = useRef<typeof visit | null>(visit);
  useLayoutEffect(() => {
    currentVisit.current = visit;
    return () => { currentVisit.current = null; };
  }, [visit]);

  return useCallback(() => {
    if (currentVisit.current !== visit) return Promise.resolve();
    if (visit.pending) return visit.pending;
    visit.pending = (async () => {
      try {
        await refreshGithubReadCache(path);
        if (currentVisit.current !== visit) return;
        await invalidate();
      } catch (error) {
        if (currentVisit.current === visit) {
          toast.failure("Couldn't refresh pull request", error);
        }
      }
    })().finally(() => { visit.pending = null; });
    return visit.pending;
  }, [path, visit, invalidate]);
}