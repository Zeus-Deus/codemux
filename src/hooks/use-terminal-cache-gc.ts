import { useEffect } from "react";
import { useAppStore } from "@/stores/app-store";

export const PERSISTENT_TERMINAL_CACHE_ENABLED = false;

/** Deferred so the module (and xterm behind it) loads on first use only. */
export function loadTerminalCache() {
  return import("@/components/terminal/terminal-cache");
}

const tracked = new Set<string>();

export function useTerminalCacheGc() {
  useEffect(() => {
    if (!PERSISTENT_TERMINAL_CACHE_ENABLED) return;
    const initial = useAppStore.getState().appState?.terminal_sessions ?? [];
    for (const s of initial) tracked.add(s.session_id);

    return useAppStore.subscribe((state) => {
      const sessions = state.appState?.terminal_sessions;
      if (!sessions) return;
      const live = new Set(sessions.map((s) => s.session_id));
      const gone: string[] = [];
      for (const sid of tracked) {
        if (!live.has(sid)) {
          tracked.delete(sid);
          gone.push(sid);
        }
      }
      for (const sid of live) tracked.add(sid);
      if (gone.length === 0) return;
      void loadTerminalCache().then(({ disposeTerminal }) => {
        for (const sid of gone) disposeTerminal(sid);
      });
    });
  }, []);
}
