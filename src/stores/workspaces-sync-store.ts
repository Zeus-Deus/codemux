import { useEffect } from "react";
import { create } from "zustand";
import { shallow } from "zustand/shallow";

import { workspacesSyncList, type WorkspaceSyncView } from "@/tauri/commands";

interface WorkspacesSyncStore {
  rows: WorkspaceSyncView[];
  loading: boolean;
  error: string | null;
  loaded: boolean;
  init: () => Promise<void>;
  refresh: () => Promise<void>;
}

let inFlight: Promise<void> | null = null;
let pollHandle: ReturnType<typeof setInterval> | null = null;
let subscriberCount = 0;

export const useWorkspacesSyncStore = create<WorkspacesSyncStore>(
  (set, get) => ({
    rows: [],
    loading: false,
    error: null,
    loaded: false,

    init: () => {
      if (get().loaded || inFlight) {
        return inFlight ?? Promise.resolve();
      }
      return get().refresh();
    },

    refresh: () => {
      if (inFlight) return inFlight;
      set({ loading: true, error: null });
      inFlight = workspacesSyncList()
        .then((rows) => {
          set((state) => ({
            rows: state.rows.length === rows.length
              && state.rows.every((row, index) => shallow(row, rows[index]))
              ? state.rows
              : rows,
            loading: false,
            loaded: true,
            error: null,
          }));
        })
        .catch((err: unknown) => {
          const message = typeof err === "string" ? err : String(err);
          set({ loading: false, loaded: true, error: message });
        })
        .finally(() => {
          inFlight = null;
        });
      return inFlight;
    },
  }),
);

function ensurePolling() {
  if (pollHandle !== null) return;
  pollHandle = setInterval(() => {
    if (subscriberCount > 0) {
      void useWorkspacesSyncStore.getState().refresh();
    }
  }, 5_000);
}

export function useWorkspacesSync(): WorkspaceSyncView[] {
  const rows = useWorkspacesSyncStore((s) => s.rows);
  const refresh = useWorkspacesSyncStore((s) => s.refresh);

  useEffect(() => {
    incrementWorkspacesSyncSubscribers();
    void refresh();
    ensurePolling();
    return () => {
      decrementWorkspacesSyncSubscribers();
    };
  }, [refresh]);

  return rows;
}

export function useWorkspacesSyncStatus(): {
  rows: WorkspaceSyncView[];
  loading: boolean;
  loaded: boolean;
  error: string | null;
  refresh: () => Promise<void>;
} {
  const rows = useWorkspacesSyncStore((s) => s.rows);
  const loading = useWorkspacesSyncStore((s) => s.loading);
  const loaded = useWorkspacesSyncStore((s) => s.loaded);
  const error = useWorkspacesSyncStore((s) => s.error);
  const refresh = useWorkspacesSyncStore((s) => s.refresh);
  return { rows, loading, loaded, error, refresh };
}

export function __resetWorkspacesSyncStoreForTests() {
  inFlight = null;
  if (pollHandle !== null) {
    clearInterval(pollHandle);
    pollHandle = null;
  }
  subscriberCount = 0;
  useWorkspacesSyncStore.setState({
    rows: [],
    loading: false,
    error: null,
    loaded: false,
  });
}

export function incrementWorkspacesSyncSubscribers() {
  subscriberCount += 1;
}
export function decrementWorkspacesSyncSubscribers() {
  subscriberCount = Math.max(0, subscriberCount - 1);
  if (subscriberCount === 0 && pollHandle !== null) {
    clearInterval(pollHandle);
    pollHandle = null;
  }
}
