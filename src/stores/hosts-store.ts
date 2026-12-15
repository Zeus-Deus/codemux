import { create } from "zustand";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { hostsList, type HostView } from "@/tauri/commands";

export const HOSTS_CHANGED_EVENT = "hosts-changed";

interface HostsStore {
  hosts: HostView[];
  loading: boolean;
  error: string | null;
  loaded: boolean;
  init: () => Promise<void>;
  refresh: () => Promise<void>;
}

let inFlight: Promise<void> | null = null;
let changesListener: Promise<UnlistenFn | void> | null = null;

function listenForChanges(): void {
  if (changesListener) return;
  changesListener = listen(HOSTS_CHANGED_EVENT, () => {
    const pending = inFlight;
    if (pending) void pending.then(() => useHostsStore.getState().refresh());
    else void useHostsStore.getState().refresh();
  }).catch(() => {
    changesListener = null;
  });
}

export const useHostsStore = create<HostsStore>((set, get) => ({
  hosts: [],
  loading: false,
  error: null,
  loaded: false,

  init: () => {
    listenForChanges();
    if (get().loaded || inFlight) {
      return inFlight ?? Promise.resolve();
    }
    return get().refresh();
  },

  refresh: () => {
    listenForChanges();
    if (inFlight) {
      return inFlight;
    }
    set({ loading: true, error: null });
    inFlight = hostsList()
      .then((list) => {
        set({ hosts: list, loading: false, loaded: true, error: null });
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
}));

export function __resetHostsStoreForTests() {
  inFlight = null;
  void changesListener?.then((unlisten) => unlisten?.());
  changesListener = null;
  useHostsStore.setState({
    hosts: [],
    loading: false,
    error: null,
    loaded: false,
  });
}

export function useHosts(): HostView[] {
  const hosts = useHostsStore((s) => s.hosts);
  const loaded = useHostsStore((s) => s.loaded);
  const init = useHostsStore((s) => s.init);
  // Kick off the first fetch lazily on first read. React 18+ runs
  // this during render which is normally a no-no, but `init()` is
  // idempotent (returns the same in-flight promise) and never
  // touches state synchronously — so it's safe.
  if (!loaded) {
    void init();
  }
  return hosts;
}
