import { create } from "zustand";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { dbGetUiState, dbSetUiState, setWorkspacePinned } from "@/tauri/commands";
import type { InboxDrop } from "@/components/layout/sidebar-inbox-order";

export const SETTLED_UI_STATE_KEY = "sidebar.inbox.settled";

export interface SettledEntry {
  id: string;
  at: number;
  workEndedAt?: number;
}

export interface SnoozeEntry {
  id: string;
  at: number;
  until: number;
}

export function resolveSettledTimestamp(entry: SettledEntry): number {
  return entry.workEndedAt ?? entry.at;
}

interface PersistedInbox {
  order: string[];
  settled: SettledEntry[];
  snoozed: SnoozeEntry[];
  keepActive: string[];
  keepWrapping: string[];
  activity: Record<string, number>;
}

const ACTIVITY_WRITE_THROTTLE_MS = 60_000;

type KeepActive = Record<string, true | "wrapping">;

interface SidebarInboxStore {
  order: string[];
  pinOverrides: Record<string, boolean>;
  pendingDrop: boolean;
  applyDrop: (drop: InboxDrop, wasPinned: boolean) => Promise<void>;
  setPinned: (id: string, pinned: boolean) => Promise<void>;
  reconcilePins: (workspaces: readonly { workspace_id: string; pinned_at?: number | null }[]) => void;
  loaded: boolean;
  settled: SettledEntry[];
  snoozed: SnoozeEntry[];
  keepActive: KeepActive;
  activity: Record<string, number>;
  filter: string | null;
  remoteJumpId: string | null;
  remoteJumpAvailable: boolean;
  setRemoteJumpId: (id: string | null) => void;
  load: () => Promise<void>;
  settle: (workspaceId: string, workEndedAt?: number) => void;
  unsettle: (workspaceId: string, reason: "user" | "activity") => void;
  snooze: (workspaceId: string, until: number) => void;
  unsnooze: (workspaceId: string, reason: "user" | "activity" | "timer") => void;
  noteActivity: (
    workspaceId: string,
    at: number,
    opts?: { clearPin?: boolean },
  ) => void;
  setFilter: (projectPath: string | null) => void;
  prune: (validIds: Set<string>) => void;
}

let loadPromise: Promise<void> | null = null;
const writes = new Set<Promise<void>>();
let dropInFlight = false;
let dropDone = Promise.resolve();
let dirtyDuringDrop = false;
let browserWriteQueued = false;

function writeInbox(state: Pick<SidebarInboxStore, "settled" | "snoozed" | "keepActive" | "activity" | "order">): Promise<void> {
  const blob: PersistedInbox = {
    order: state.order,
    settled: state.settled,
    snoozed: state.snoozed,
    keepActive: Object.keys(state.keepActive).filter((id) => state.keepActive[id] === true),
    keepWrapping: Object.keys(state.keepActive).filter((id) => state.keepActive[id] === "wrapping"),
    activity: state.activity,
  };
  const write = Promise.resolve(dbSetUiState(SETTLED_UI_STATE_KEY, JSON.stringify(blob))).then(() => {});
  writes.add(write);
  void write.then(() => writes.delete(write), () => writes.delete(write));
  return write;
}

function persist(state: {
  settled: SettledEntry[];
  snoozed: SnoozeEntry[];
  keepActive: KeepActive;
  activity: Record<string, number>;
}): void {
  if (dropInFlight) { dirtyDuringDrop = true; return; }
  if (isRemoteClient()) {
    // The browser shim uses synchronous localStorage. A first sweep may
    // stamp hundreds of rows in one turn. Serialize the final inbox once.
    if (browserWriteQueued) return;
    browserWriteQueued = true;
    queueMicrotask(() => {
      browserWriteQueued = false;
      if (dropInFlight) { dirtyDuringDrop = true; return; }
      void writeInbox(useSidebarInboxStore.getState()).catch(console.error);
    });
    return;
  }
  void writeInbox({ ...state, order: useSidebarInboxStore.getState().order }).catch(console.error);
}

interface ParsedInbox {
  order: string[];
  settled: SettledEntry[];
  snoozed: SnoozeEntry[];
  keepActive: KeepActive;
  activity: Record<string, number>;
}

function parseSettledEntries(value: unknown): SettledEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (x): x is SettledEntry =>
      typeof x === "object" &&
      x !== null &&
      typeof (x as SettledEntry).id === "string" &&
      typeof (x as SettledEntry).at === "number",
  );
}

function parseSnoozeEntries(value: unknown): SnoozeEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (x): x is SnoozeEntry =>
      typeof x === "object" &&
      x !== null &&
      typeof (x as SnoozeEntry).id === "string" &&
      typeof (x as SnoozeEntry).at === "number" &&
      typeof (x as SnoozeEntry).until === "number",
  );
}

function parseInbox(raw: string | null): ParsedInbox {
  const empty: ParsedInbox = { order: [], settled: [], snoozed: [], keepActive: {}, activity: {} };
  if (!raw) return empty;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return {
        order: [],
        settled: parseSettledEntries(parsed),
        snoozed: [],
        keepActive: {},
        activity: {},
      };
    }
    if (typeof parsed !== "object" || parsed === null) return empty;
    const obj = parsed as Record<string, unknown>;
    const keepActive: KeepActive = {};
    if (Array.isArray(obj.keepActive)) {
      for (const id of obj.keepActive) {
        if (typeof id === "string") keepActive[id] = true;
      }
    }
    if (Array.isArray(obj.keepWrapping)) {
      for (const id of obj.keepWrapping) {
        if (typeof id === "string" && !keepActive[id]) keepActive[id] = "wrapping";
      }
    }
    const activity: Record<string, number> = {};
    if (typeof obj.activity === "object" && obj.activity !== null) {
      for (const [id, at] of Object.entries(obj.activity as Record<string, unknown>)) {
        if (typeof at === "number") activity[id] = at;
      }
    }
    return {
      order: Array.isArray(obj.order)
        ? [...new Set(obj.order.filter((id): id is string => typeof id === "string" && id.length > 0))]
        : [],
      settled: parseSettledEntries(obj.settled),
      snoozed: parseSnoozeEntries(obj.snoozed),
      keepActive,
      activity,
    };
  } catch {
    return empty;
  }
}

export const useSidebarInboxStore = create<SidebarInboxStore>((set, get) => ({
  order: [],
  pinOverrides: {},
  pendingDrop: false,
  loaded: false,
  settled: [],
  snoozed: [],
  keepActive: {},
  activity: {},
  filter: null,
  remoteJumpId: null,
  remoteJumpAvailable: false,
  setRemoteJumpId: (remoteJumpId) => set({ remoteJumpId }),

  load: () => {
    if (loadPromise) return loadPromise;
    loadPromise = dbGetUiState(SETTLED_UI_STATE_KEY)
      .then((raw) => {
        const parsed = parseInbox(raw);
        set({
          order: parsed.order,
          settled: parsed.settled,
          snoozed: parsed.snoozed,
          keepActive: parsed.keepActive,
          activity: parsed.activity,
          loaded: true,
        });
      })
      .catch(() => {
        set({ loaded: true });
      });
    return loadPromise;
  },

  reconcilePins: (workspaces) => {
    const overrides = get().pinOverrides;
    if (Object.keys(overrides).length === 0) return;
    const actual = new Map(workspaces.map((ws) => [ws.workspace_id, ws.pinned_at != null]));
    const remaining = Object.fromEntries(Object.entries(overrides).filter(
      ([id, pinned]) => actual.has(id) && actual.get(id) !== pinned,
    ));
    if (Object.keys(remaining).length !== Object.keys(overrides).length) set({ pinOverrides: remaining });
  },

  setPinned: async (id, pinned) => {
    if (dropInFlight) await dropDone;
    const pinOverrides = { ...get().pinOverrides };
    delete pinOverrides[id];
    set({ pinOverrides });
    await setWorkspacePinned(id, pinned);
  },

  applyDrop: async (drop, wasPinned) => {
    if (dropInFlight) throw new Error("A workspace move is already being saved");
    const { id, pinned, order } = drop;
    const before = get();
    const oldSettled = before.settled.filter((entry) => entry.id === id);
    const oldSnoozed = before.snoozed.filter((entry) => entry.id === id);
    const nextKeepActive = { ...before.keepActive };
    if (drop.destination === "active") nextKeepActive[id] = true;
    else if (drop.destination === "wrapping") nextKeepActive[id] = "wrapping";
    else delete nextKeepActive[id];
    dropInFlight = true;
    let finishDrop = () => {};
    dropDone = new Promise<void>((resolve) => { finishDrop = resolve; });
    dirtyDuringDrop = false;
    set({
      pendingDrop: true,
      order,
      pinOverrides: wasPinned !== pinned ? { ...before.pinOverrides, [id]: pinned } : before.pinOverrides,
      ...(wasPinned && !pinned ? {
        settled: before.settled.filter((entry) => entry.id !== id),
        snoozed: before.snoozed.filter((entry) => entry.id !== id),
        keepActive: nextKeepActive,
      } : {}),
    });
    try {
      await Promise.allSettled([...writes]);
      dirtyDuringDrop = false;
      await writeInbox(get());
      if (wasPinned !== pinned) await setWorkspacePinned(id, pinned);
    } catch (error) {
      const current = get();
      const pinOverrides = { ...current.pinOverrides };
      delete pinOverrides[id];
      const canRestoreShelves = wasPinned && !pinned &&
        current.keepActive[id] === nextKeepActive[id] &&
        !current.settled.some((entry) => entry.id === id) &&
        !current.snoozed.some((entry) => entry.id === id);
      const keepActive = { ...current.keepActive };
      if (canRestoreShelves) {
        if (before.keepActive[id]) keepActive[id] = before.keepActive[id];
        else delete keepActive[id];
      }
      set({
        pinOverrides,
        order: before.order.filter((key) => current.order.includes(key)),
        ...(canRestoreShelves ? {
          settled: [...current.settled, ...oldSettled],
          snoozed: [...current.snoozed, ...oldSnoozed],
          keepActive,
        } : {}),
      });
      await writeInbox(get()).catch(console.error);
      throw error;
    } finally {
      dropInFlight = false;
      set({ pendingDrop: false });
      if (dirtyDuringDrop) persist(get());
      dirtyDuringDrop = false;
      finishDrop();
    }
  },

  settle: (workspaceId, workEndedAt) => {
    const { settled, snoozed, keepActive, activity } = get();
    const alreadySettled = settled.some((e) => e.id === workspaceId);
    const pinned = keepActive[workspaceId] !== undefined;
    const wasSnoozed = snoozed.some((e) => e.id === workspaceId);
    if (alreadySettled && !pinned && !wasSnoozed) return;
    const entry: SettledEntry = { id: workspaceId, at: Date.now() };
    if (workEndedAt !== undefined) entry.workEndedAt = workEndedAt;
    const nextSettled = alreadySettled ? settled : [entry, ...settled];
    const nextSnoozed = wasSnoozed
      ? snoozed.filter((e) => e.id !== workspaceId)
      : snoozed;
    let nextKeepActive = keepActive;
    if (pinned) {
      nextKeepActive = { ...keepActive };
      delete nextKeepActive[workspaceId];
    }
    set({ settled: nextSettled, snoozed: nextSnoozed, keepActive: nextKeepActive });
    persist({
      settled: nextSettled,
      snoozed: nextSnoozed,
      keepActive: nextKeepActive,
      activity,
    });
  },

  unsettle: (workspaceId, reason) => {
    const { settled, snoozed, keepActive, activity } = get();
    const wasSettled = settled.some((e) => e.id === workspaceId);
    const pinned = keepActive[workspaceId] !== undefined;
    const willPin = reason === "user";
    const pinChanges = willPin ? keepActive[workspaceId] !== true : pinned;
    if (!wasSettled && !pinChanges) return;
    const nextSettled = wasSettled
      ? settled.filter((e) => e.id !== workspaceId)
      : settled;
    let nextKeepActive = keepActive;
    if (willPin && keepActive[workspaceId] !== true) {
      nextKeepActive = { ...keepActive, [workspaceId]: true };
    } else if (!willPin && pinned) {
      nextKeepActive = { ...keepActive };
      delete nextKeepActive[workspaceId];
    }
    set({ settled: nextSettled, keepActive: nextKeepActive });
    persist({ settled: nextSettled, snoozed, keepActive: nextKeepActive, activity });
  },

  snooze: (workspaceId, until) => {
    const { settled, snoozed, keepActive, activity } = get();
    const nextSnoozed: SnoozeEntry[] = [
      { id: workspaceId, at: Date.now(), until },
      ...snoozed.filter((e) => e.id !== workspaceId),
    ];
    const nextSettled = settled.filter((e) => e.id !== workspaceId);
    let nextKeepActive = keepActive;
    if (keepActive[workspaceId] !== undefined) {
      nextKeepActive = { ...keepActive };
      delete nextKeepActive[workspaceId];
    }
    set({ settled: nextSettled, snoozed: nextSnoozed, keepActive: nextKeepActive });
    persist({
      settled: nextSettled,
      snoozed: nextSnoozed,
      keepActive: nextKeepActive,
      activity,
    });
  },

  unsnooze: (workspaceId, reason) => {
    const { settled, snoozed, keepActive, activity } = get();
    const wasSnoozed = snoozed.some((e) => e.id === workspaceId);
    const pinned = keepActive[workspaceId] !== undefined;
    const willPin = reason === "user";
    const willUnpin = reason === "activity" && pinned;
    const pinChanges = willPin ? keepActive[workspaceId] !== true : willUnpin;
    if (!wasSnoozed && !pinChanges) return;
    const nextSnoozed = wasSnoozed
      ? snoozed.filter((e) => e.id !== workspaceId)
      : snoozed;
    let nextKeepActive = keepActive;
    if (willPin && keepActive[workspaceId] !== true) {
      nextKeepActive = { ...keepActive, [workspaceId]: true };
    } else if (willUnpin) {
      nextKeepActive = { ...keepActive };
      delete nextKeepActive[workspaceId];
    }
    set({ snoozed: nextSnoozed, keepActive: nextKeepActive });
    persist({ settled, snoozed: nextSnoozed, keepActive: nextKeepActive, activity });
  },

  noteActivity: (workspaceId, at, opts) => {
    const { settled, snoozed, keepActive, activity } = get();
    const prev = activity[workspaceId];
    const clearPin = opts?.clearPin === true;
    const pinned = clearPin && keepActive[workspaceId] !== undefined;
    const stampChanges = prev === undefined || at - prev > ACTIVITY_WRITE_THROTTLE_MS;
    if (!stampChanges && !pinned) return;
    const nextActivity = stampChanges ? { ...activity, [workspaceId]: at } : activity;
    let nextKeepActive = keepActive;
    if (pinned) {
      nextKeepActive = { ...keepActive };
      delete nextKeepActive[workspaceId];
    }
    set({ activity: nextActivity, keepActive: nextKeepActive });
    persist({ settled, snoozed, keepActive: nextKeepActive, activity: nextActivity });
  },

  setFilter: (projectPath) => set({ filter: projectPath }),

  prune: (validIds) => {
    const { settled, snoozed, keepActive, activity } = get();
    const nextOrder = get().order.filter((id) => validIds.has(id));
    const nextSettled = settled.filter((e) => validIds.has(e.id));
    const nextSnoozed = snoozed.filter((e) => validIds.has(e.id));
    const nextKeepActive: KeepActive = {};
    for (const id of Object.keys(keepActive)) {
      if (validIds.has(id)) nextKeepActive[id] = keepActive[id];
    }
    const nextActivity: Record<string, number> = {};
    for (const [id, at] of Object.entries(activity)) {
      if (validIds.has(id)) nextActivity[id] = at;
    }
    const changed =
      nextOrder.length !== get().order.length ||
      nextSettled.length !== settled.length ||
      nextSnoozed.length !== snoozed.length ||
      Object.keys(nextKeepActive).length !== Object.keys(keepActive).length ||
      Object.keys(nextActivity).length !== Object.keys(activity).length;
    if (!changed) return;
    set({
      order: nextOrder,
      settled: nextSettled,
      snoozed: nextSnoozed,
      keepActive: nextKeepActive,
      activity: nextActivity,
    });
    persist({
      settled: nextSettled,
      snoozed: nextSnoozed,
      keepActive: nextKeepActive,
      activity: nextActivity,
    });
  },
}));

export function __resetSidebarInboxStoreForTests(): void {
  loadPromise = null;
  writes.clear();
  dropInFlight = false;
  dropDone = Promise.resolve();
  dirtyDuringDrop = false;
  useSidebarInboxStore.setState({
    order: [],
    pinOverrides: {},
    pendingDrop: false,
    loaded: false,
    settled: [],
    snoozed: [],
    keepActive: {},
    activity: {},
    filter: null,
    remoteJumpId: null,
    remoteJumpAvailable: false,
  });
}
