import { useEffect } from "react";
import { create } from "zustand";

import {
  followUpList,
  followUpProviders,
  type FollowUpProvider,
  type FollowUpTaskRow,
} from "@/tauri/commands";
import { onFollowUpChanged } from "@/tauri/events";

interface FollowUpStore {
  rows: Record<string, FollowUpTaskRow[]>;
  providers: FollowUpProvider[] | null;
  refresh: (parentThreadId: string) => Promise<void>;
  loadProviders: () => Promise<void>;
}

const watched = new Set<string>();
const inFlight = new Map<string, Promise<void>>();
const dirty = new Set<string>();
let providersInFlight: Promise<void> | null = null;

export const useFollowUpStore = create<FollowUpStore>((set) => ({
  rows: {},
  providers: null,
  refresh: (parentThreadId) => {
    watched.add(parentThreadId);
    const running = inFlight.get(parentThreadId);
    if (running) {
      dirty.add(parentThreadId);
      return running;
    }
    const loop = async () => {
      try {
        do {
          dirty.delete(parentThreadId);
          try {
            const rows = await followUpList(parentThreadId);
            set((state) => ({
              rows: { ...state.rows, [parentThreadId]: rows },
            }));
          } catch (error) {
            console.warn("[follow-ups] list failed", error);
          }
        } while (dirty.has(parentThreadId));
      } finally {
        inFlight.delete(parentThreadId);
      }
    };
    const next = loop();
    inFlight.set(parentThreadId, next);
    return next;
  },
  loadProviders: () => {
    providersInFlight ??= followUpProviders()
      .then((providers) => set({ providers }))
      .catch((error) => {
        providersInFlight = null;
        console.warn("[follow-ups] providers failed", error);
      });
    return providersInFlight;
  },
}));

let listening: Promise<unknown> | null = null;
function listenOnce() {
  listening ??= onFollowUpChanged(({ parent_thread_id }) => {
    if (watched.has(parent_thread_id)) {
      void useFollowUpStore.getState().refresh(parent_thread_id);
    }
  }).catch((error) => {
    listening = null;
    console.warn("[follow-ups] listen failed", error);
  });
}

const EMPTY: FollowUpTaskRow[] = [];

export function useFollowUpRows(
  parentThreadId: string | null,
): FollowUpTaskRow[] {
  const rows = useFollowUpStore((state) =>
    parentThreadId ? (state.rows[parentThreadId] ?? EMPTY) : EMPTY,
  );
  useEffect(() => {
    if (!parentThreadId) return;
    listenOnce();
    void useFollowUpStore.getState().refresh(parentThreadId);
  }, [parentThreadId]);
  return rows;
}

export function useFollowUpProviders(): FollowUpProvider[] | null {
  const providers = useFollowUpStore((state) => state.providers);
  useEffect(() => {
    void useFollowUpStore.getState().loadProviders();
  }, []);
  return providers;
}

export function resetFollowUpStoreForTests() {
  watched.clear();
  inFlight.clear();
  dirty.clear();
  providersInFlight = null;
  listening = null;
  useFollowUpStore.setState({ rows: {}, providers: null });
}
