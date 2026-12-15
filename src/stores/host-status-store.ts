import { useEffect } from "react";
import { create } from "zustand";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

import {
  HOSTS_STATUS_CHANGED_EVENT,
  hostsStatusList,
  type HostStatusView,
} from "@/tauri/commands";

interface HostStatusStore {
  statuses: Record<number, HostStatusView>;
  loaded: boolean;
  init: () => Promise<void>;
  refresh: () => Promise<void>;
  applyAll: (rows: HostStatusView[]) => void;
}

let inFlight: Promise<void> | null = null;

function toMap(rows: HostStatusView[]): Record<number, HostStatusView> {
  const map: Record<number, HostStatusView> = {};
  for (const row of rows) map[row.host_id] = row;
  return map;
}

export const useHostStatusStore = create<HostStatusStore>((set, get) => ({
  statuses: {},
  loaded: false,

  init: () => {
    if (get().loaded || inFlight) return inFlight ?? Promise.resolve();
    return get().refresh();
  },

  refresh: () => {
    if (inFlight) return inFlight;
    inFlight = hostsStatusList()
      .then((rows) => set({ statuses: toMap(rows), loaded: true }))
      .catch(() => set({ loaded: true }))
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  },

  applyAll: (rows) => set({ statuses: toMap(rows), loaded: true }),
}));

let subscribers = 0;
let unlisten: UnlistenFn | null = null;
let attaching: Promise<void> | null = null;

function attachListener(): void {
  if (unlisten || attaching) return;
  attaching = listen<HostStatusView[]>(HOSTS_STATUS_CHANGED_EVENT, (event) => {
    useHostStatusStore.getState().applyAll(event.payload);
  })
    .then((fn) => {
      if (subscribers === 0) fn();
      else unlisten = fn;
    })
    .catch(() => {
      // Without the event the store still holds the initial fetch; a
      // later consumer will retry the subscription.
    })
    .finally(() => {
      attaching = null;
    });
}

function releaseListener(): void {
  unlisten?.();
  unlisten = null;
}

export function useHostStatuses(): Record<number, HostStatusView> {
  const statuses = useHostStatusStore((s) => s.statuses);
  const loaded = useHostStatusStore((s) => s.loaded);
  const init = useHostStatusStore((s) => s.init);

  useEffect(() => {
    if (!loaded) void init();
  }, [loaded, init]);

  useEffect(() => {
    subscribers += 1;
    attachListener();
    return () => {
      subscribers -= 1;
      if (subscribers === 0) releaseListener();
    };
  }, []);

  return statuses;
}

export function __resetHostStatusStoreForTests() {
  inFlight = null;
  attaching = null;
  releaseListener();
  subscribers = 0;
  useHostStatusStore.setState({ statuses: {}, loaded: false });
}
