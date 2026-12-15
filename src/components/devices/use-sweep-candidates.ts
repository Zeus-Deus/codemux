import { useEffect, useMemo } from "react";
import { create } from "zustand";

import { useAppStore } from "@/stores/app-store";
import { useSidebarInboxStore } from "@/stores/sidebar-inbox-store";
import { workspacesWorktreeSizes } from "@/tauri/commands";

export interface SweepCandidate {
  id: string;
  title: string;
  bytes: number | null;
}

type SizeEntry = number | null | false;

interface WorktreeSizesStore {
  entries: Record<string, SizeEntry>;
}

const useWorktreeSizesStore = create<WorktreeSizesStore>(() => ({ entries: {} }));

const pending = new Set<string>();

async function requestSizes(ids: readonly string[]): Promise<void> {
  const { entries } = useWorktreeSizesStore.getState();
  const missing = ids.filter((id) => !(id in entries) && !pending.has(id));
  if (missing.length === 0) return;
  for (const id of missing) pending.add(id);
  try {
    const sizes = await workspacesWorktreeSizes(missing);
    useWorktreeSizesStore.setState((s) => {
      const next = { ...s.entries };
      for (const id of missing) next[id] = id in sizes ? sizes[id] : false;
      return { entries: next };
    });
  } catch {
    // Left unknown; the next settled-set change asks again.
  } finally {
    for (const id of missing) pending.delete(id);
  }
}

export function evictWorktreeSizes(ids: readonly string[]): void {
  if (ids.length === 0) return;
  useWorktreeSizesStore.setState((s) => {
    const next = { ...s.entries };
    for (const id of ids) delete next[id];
    return { entries: next };
  });
}

export function __resetWorktreeSizesForTests(): void {
  pending.clear();
  useWorktreeSizesStore.setState({ entries: {} });
}

export interface SweepCandidates {
  candidates: SweepCandidate[];
  knownBytes: number | null;
}

function selectWorkspaceKey(state: {
  appState: { workspaces: readonly { workspace_id: string; title: string }[] } | null;
}): string {
  return (state.appState?.workspaces ?? [])
    .map((ws) => `${ws.workspace_id}\t${ws.title}`)
    .join("\n");
}

export function useSweepCandidates(): SweepCandidates {
  const settled = useSidebarInboxStore((s) => s.settled);
  const loadInbox = useSidebarInboxStore((s) => s.load);
  const workspaceKey = useAppStore(selectWorkspaceKey);
  const entries = useWorktreeSizesStore((s) => s.entries);

  useEffect(() => {
    void loadInbox();
  }, [loadInbox]);

  const settledIds = useMemo(() => {
    const titleById = new Map<string, string>();
    if (workspaceKey) {
      for (const line of workspaceKey.split("\n")) {
        const [id, title] = line.split("\t");
        titleById.set(id, title);
      }
    }
    return settled.flatMap((entry) => {
      const title = titleById.get(entry.id);
      return title === undefined ? [] : [{ id: entry.id, title }];
    });
  }, [settled, workspaceKey]);

  const settledKey = settledIds.map((s) => s.id).join("\n");
  useEffect(() => {
    const ids = settledKey ? settledKey.split("\n") : [];
    const keep = new Set(ids);
    evictWorktreeSizes(
      Object.keys(useWorktreeSizesStore.getState().entries).filter(
        (id) => !keep.has(id),
      ),
    );
    void requestSizes(ids);
  }, [settledKey]);

  return useMemo(() => {
    const candidates: SweepCandidate[] = [];
    let knownBytes: number | null = null;
    for (const { id, title } of settledIds) {
      const entry = entries[id];
      if (entry === undefined || entry === false) continue;
      candidates.push({ id, title, bytes: entry });
      if (entry !== null) knownBytes = (knownBytes ?? 0) + entry;
    }
    return { candidates, knownBytes };
  }, [settledIds, entries]);
}
