// Auto-trigger for the skills sync engine (Stage 3).
//
// Two trigger sources:
//
//   1. "Sync just became available" — emitted as part of the
//      `sync-state-changed` event when the user signs in. We want
//      the first pull to land immediately so the user sees their
//      skills appear without manually pressing anything.
//
//   2. "Skills directory changed" — emitted by Step 7's existing
//      `skills-changed` watcher whenever a SKILL.md is created /
//      modified / deleted in any tracked directory. Rather than
//      pushing each file diff individually we kick a full
//      `skillsSyncNow` after a short debounce, which walks every
//      syncable path and picks up everything that changed since
//      the last cycle. Simpler than per-file diffing and matches
//      Vexis's "sync the whole table on every trigger" pattern.
//
// All triggers route through `skillsSyncNow`. The engine's
// internal state machine guarantees serialization, so even a
// burst of file events results in one sync cycle (the second
// caller waits for the first to finish).

import { useCallback, useEffect, useRef } from "react";
import { listen, type EventCallback, type UnlistenFn } from "@tauri-apps/api/event";
import { useTauriEvent } from "./use-tauri-event";
import {
  onSyncStateChanged,
  type SyncStateChangedPayload,
} from "@/tauri/events";
import { useAuthStore } from "@/stores/auth-store";
import { useFeatureFlags } from "@/stores/feature-flags";
import { useSkillsStore } from "@/stores/skills-store";
import { skillsSyncNow } from "@/tauri/commands";

const SKILLS_CHANGED_DEBOUNCE_MS = 1_500;

const onSkillsChanged = (cb: EventCallback<void>): Promise<UnlistenFn> =>
  listen<void>("skills-changed", () => cb({ event: "skills-changed", id: 0, payload: undefined }));

function fireSyncIfReady() {
  const state = useAuthStore.getState();
  if (!state.isAuthenticated || !state.syncAvailable) {
    return;
  }
  void skillsSyncNow().catch((err) => {
    // eslint-disable-next-line no-console
    console.warn("[skills_sync] background sync failed:", err);
  });
}

export function useSkillsSync() {
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enableAgentChat = useFeatureFlags((s) => s.enableAgentChat);

  const handleSyncStateChanged = useCallback(
    (payload: SyncStateChangedPayload) => {
      if (!enableAgentChat) return;
      if (payload.syncAvailable) {
        fireSyncIfReady();
      }
    },
    [enableAgentChat],
  );
  useTauriEvent(onSyncStateChanged, handleSyncStateChanged, [
    handleSyncStateChanged,
  ]);

  const handleSkillsChanged = useCallback(() => {
    useSkillsStore.getState().invalidate();
    if (!enableAgentChat) return;
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      fireSyncIfReady();
    }, SKILLS_CHANGED_DEBOUNCE_MS);
  }, [enableAgentChat]);
  useTauriEvent(onSkillsChanged, handleSkillsChanged, [handleSkillsChanged]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!enableAgentChat) return;
    const intervalId = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      fireSyncIfReady();
    }, PERIODIC_SYNC_INTERVAL_MS);
    return () => window.clearInterval(intervalId);
  }, [enableAgentChat]);
}

/// 5 minutes — the standard "we're not in a hurry" cadence used
/// by both Vexis and Codemux's other periodic background work
/// (settings-sync, auth re-verify on focus). Short enough that a
/// user who edited a skill on another device sees it within
/// minutes, long enough that a stuck-open Codemux window doesn't
/// hammer the API.
const PERIODIC_SYNC_INTERVAL_MS = 5 * 60 * 1_000;
