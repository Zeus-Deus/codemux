import { create } from "zustand";

export type PluginKind = "bundled" | "disk";
export type PluginStatus = "disabled" | "loading" | "error" | "loaded";
export type PluginTier = "official" | "unverified" | "local";

export interface PluginRecord {
  id: string;
  name: string;
  kind: PluginKind;
  status: PluginStatus;
  tier: PluginTier;
  description?: string;
  version?: string;
  error?: string;
  file?: string;
  origin?: { source: string; repo: string; sha: string; catalogId?: string };
  inert?: boolean;
  defaultEnabled?: boolean;
}

export interface PluginHandle {
  activate: () => void | Promise<void>;
  deactivate: () => void;
}

interface PluginsState {
  records: Record<string, PluginRecord>;
  decisions: Record<string, boolean>;
  decisionsLoaded: boolean;
  disabledByEnv: boolean;
  paused: boolean;
  pausedReason: string | null;
  rootPath: string | null;
  unsavedDecisions: Record<string, string | null>;
  changing: Record<string, true>;
}

export const usePluginsStore = create<PluginsState>()(() => ({
  records: {},
  decisions: {},
  decisionsLoaded: false,
  disabledByEnv: false,
  paused: false,
  pausedReason: null,
  rootPath: null,
  unsavedDecisions: {},
  changing: {},
}));

const handles = new Map<string, PluginHandle>();

export function pluginActive(id: string, defaultEnabled: boolean): boolean {
  const { decisions, changing } = usePluginsStore.getState();
  if (changing[id]) return false;
  return id in decisions ? decisions[id] : defaultEnabled;
}

export function publishPlugin(record: PluginRecord, handle?: PluginHandle): void {
  usePluginsStore.setState((s) => ({ records: { ...s.records, [record.id]: record } }));
  if (handle) handles.set(record.id, handle);
}

export function patchPlugin(id: string, patch: Partial<PluginRecord>): void {
  const current = usePluginsStore.getState().records[id];
  if (!current) return;
  usePluginsStore.setState((s) => ({ records: { ...s.records, [id]: { ...current, ...patch } } }));
}

export function dropPlugin(id: string): void {
  const { [id]: _dropped, ...rest } = usePluginsStore.getState().records;
  usePluginsStore.setState({ records: rest });
  handles.delete(id);
}

const unsaved = new Map<string, boolean>();
const latestAttempt = new Map<string, number>();
let attempts = 0;
const writes = new Map<string, Promise<void>>();

export async function beginInstallationChange(
  id: string,
): Promise<{ commit: () => void; rollback: () => void }> {
  usePluginsStore.setState((s) => ({ changing: { ...s.changing, [id]: true } }));
  for (let chain = writes.get(id); chain; chain = writes.get(id)) {
    await chain.catch(() => undefined);
    if (writes.get(id) === chain) writes.delete(id);
  }
  const end = () =>
    usePluginsStore.setState((s) => {
      const { [id]: _done, ...rest } = s.changing;
      return { changing: rest };
    });
  let settled = false;
  return {
    commit: () => {
      if (settled) return;
      settled = true;
      unsaved.delete(id);
      latestAttempt.delete(id);
      usePluginsStore.setState((s) => {
        const { [id]: _gone, ...rest } = s.unsavedDecisions;
        const { [id]: _old, ...decisions } = s.decisions;
        return { unsavedDecisions: rest, decisions };
      });
      end();
    },
    rollback: () => {
      if (settled) return;
      settled = true;
      end();
    },
  };
}

export function replaceDecisions(decisions: Record<string, boolean>): void {
  usePluginsStore.setState({ decisions: { ...decisions, ...Object.fromEntries(unsaved) } });
}

let persistDecision: (id: string, enabled: boolean) => Promise<void> = async () => {};

export function setDecisionPersistence(fn: (id: string, enabled: boolean) => Promise<void>): void {
  persistDecision = fn;
}

export async function setPluginEnabled(id: string, enabled: boolean): Promise<void> {
  if (usePluginsStore.getState().changing[id]) return;
  usePluginsStore.setState((s) => ({
    decisions: { ...s.decisions, [id]: enabled },
    unsavedDecisions: { ...s.unsavedDecisions, [id]: null },
  }));
  unsaved.set(id, enabled);
  const attempt = ++attempts;
  latestAttempt.set(id, attempt);
  const isLatest = () => latestAttempt.get(id) === attempt;
  const write = (writes.get(id) ?? Promise.resolve()).then(() => persistDecision(id, enabled));
  const tail = write.then(
    () => {
      if (!isLatest()) return;
      unsaved.delete(id);
      usePluginsStore.setState((s) => {
        const { [id]: _done, ...rest } = s.unsavedDecisions;
        return { unsavedDecisions: rest };
      });
    },
    (error) => {
      console.error(`[plugins] could not save the decision for ${id}`, error);
      if (!isLatest()) return;
      usePluginsStore.setState((s) => ({
        unsavedDecisions: { ...s.unsavedDecisions, [id]: error instanceof Error ? error.message : String(error) },
      }));
    },
  );
  writes.set(id, tail);
  void tail.finally(() => {
    if (writes.get(id) === tail) writes.delete(id);
  });
  const handle = handles.get(id);
  if (!handle) return;
  const { disabledByEnv, paused, records } = usePluginsStore.getState();
  if (enabled && (disabledByEnv || (paused && records[id]?.kind !== "bundled"))) return;
  if (enabled) {
    await handle.activate();
  } else {
    handle.deactivate();
    patchPlugin(id, { status: "disabled", error: undefined });
  }
}

export function resetPluginsStoreForTests(): void {
  handles.clear();
  unsaved.clear();
  latestAttempt.clear();
  writes.clear();
  persistDecision = async () => {};
  usePluginsStore.setState({
    records: {},
    decisions: {},
    decisionsLoaded: false,
    disabledByEnv: false,
    paused: false,
    pausedReason: null,
    rootPath: null,
    unsavedDecisions: {},
    changing: {},
  });
}
