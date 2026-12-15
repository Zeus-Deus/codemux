import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { UnlistenFn } from "@/tauri/events";

import {
  skillsSyncNow,
  skillsSyncStatus,
  type SkillsSyncStateSnapshot,
} from "@/tauri/commands";

export type SyncStateKind = "idle" | "syncing" | "error";

export interface SyncStatusUI {
  state: SyncStateKind;
  lastSyncAt: Date | null;
  startedAt: Date | null;
  lastError: string | null;
  errorAt: Date | null;
}

const onSkillsSyncStateChanged = (
  cb: (payload: SkillsSyncStateSnapshot) => void,
): Promise<UnlistenFn> =>
  listen<SkillsSyncStateSnapshot>("skills-sync-state-changed", (e) =>
    cb(e.payload),
  );

function snapshotToUi(s: SkillsSyncStateSnapshot | null): SyncStatusUI | null {
  if (!s) return null;
  switch (s.state) {
    case "idle":
      return {
        state: "idle",
        lastSyncAt:
          s.lastSyncAtMillis != null ? new Date(s.lastSyncAtMillis) : null,
        startedAt: null,
        lastError: null,
        errorAt: null,
      };
    case "syncing":
      return {
        state: "syncing",
        lastSyncAt: null,
        startedAt: new Date(s.startedAtMillis),
        lastError: null,
        errorAt: null,
      };
    case "error":
      return {
        state: "error",
        lastSyncAt: null,
        startedAt: null,
        lastError: s.lastError,
        errorAt: new Date(s.atMillis),
      };
  }
}

export function useSkillsSyncStatus(): {
  status: SyncStatusUI | null;
  syncNow: () => Promise<void>;
  isSyncing: boolean;
} {
  const [status, setStatus] = useState<SyncStatusUI | null>(null);
  const [pendingSyncs, setPendingSyncs] = useState(0);
  const lifecycleRef = useRef<{ revision: number } | null>(null);

  const refreshStatus = useCallback(async () => {
    const lifecycle = lifecycleRef.current;
    if (!lifecycle) return;
    const revision = ++lifecycle.revision;
    try {
      const snap = await skillsSyncStatus();
      if (lifecycleRef.current === lifecycle && lifecycle.revision === revision) {
        setStatus(snapshotToUi(snap));
      }
    } catch (err) {
      if (lifecycleRef.current === lifecycle && lifecycle.revision === revision) {
        // eslint-disable-next-line no-console
        console.warn("[skills_sync] status fetch failed:", err);
      }
    }
  }, []);

  useEffect(() => {
    const lifecycle = { revision: 0 };
    lifecycleRef.current = lifecycle;
    setPendingSyncs(0);
    let unlisten: UnlistenFn | null = null;
    let hasLiveStatus = false;
    void onSkillsSyncStateChanged((payload) => {
      if (lifecycleRef.current !== lifecycle) return;
      hasLiveStatus = true;
      lifecycle.revision += 1;
      setStatus(snapshotToUi(payload));
    }).then((fn) => {
      if (lifecycleRef.current !== lifecycle) {
        fn();
        return;
      }
      unlisten = fn;
      if (!hasLiveStatus) void refreshStatus();
    }).catch((err) => {
      if (lifecycleRef.current !== lifecycle) return;
      console.error("[skills_sync] listener registration failed:", err);
      void refreshStatus();
    });
    return () => {
      lifecycleRef.current = null;
      unlisten?.();
    };
  }, [refreshStatus]);

  const syncNow = useCallback(async () => {
    const lifecycle = lifecycleRef.current;
    if (!lifecycle) return;
    setPendingSyncs((count) => count + 1);
    try {
      await skillsSyncNow();
    } catch (err) {
      if (lifecycleRef.current === lifecycle) {
        // eslint-disable-next-line no-console
        console.warn("[skills_sync] sync_now failed:", err);
      }
    } finally {
      if (lifecycleRef.current === lifecycle) {
        setPendingSyncs((count) => count - 1);
        await refreshStatus();
      }
    }
  }, [refreshStatus]);

  const isSyncing = pendingSyncs > 0 || status?.state === "syncing";

  return { status, syncNow, isSyncing };
}
