import { useCallback, useEffect, useRef } from "react";
import { useTauriEvent } from "./use-tauri-event";
import {
  onAuthStateChanged,
  onAuthStorageErrorCleared,
  onSettingsSynced,
  onSyncStateChanged,
  type SyncStateChangedPayload,
} from "@/tauri/events";
import { useAuthStore } from "@/stores/auth-store";
import { useSyncedSettingsStore, DEFAULT_SETTINGS } from "@/stores/synced-settings-store";
import type { AuthStatePayload, SettingsPersistence } from "@/tauri/types";

export function useAuthEvents() {
  const setUser = useAuthStore((s) => s.setUser);
  const refreshSession = useAuthStore((s) => s.refreshSession);
  const applySettings = useSyncedSettingsStore((s) => s.applySettingsFromEvent);
  const lastCheckRef = useRef(0);

  const handleAuthEvent = useCallback(
    (payload: AuthStatePayload) => {
      const oauthCallbackExpected =
        useAuthStore.getState().oauthCallbackExpected;
      if (payload.authenticated && payload.user) {
        if (useAuthStore.getState().user?.id !== payload.user.id) {
          useSyncedSettingsStore
            .getState()
            .replaceSessionSettings(DEFAULT_SETTINGS);
        }
        setUser(payload.user);
        void useAuthStore.getState().refreshSession();
      } else {
        setUser(null);
        useSyncedSettingsStore
          .getState()
          .replaceSessionSettings(DEFAULT_SETTINGS);
        // A definitive 401 signs out locally even if its SQLite revocation
        // needs a retry. The refresh response can be discarded by the event's
        // identity transition, so carry the storage warning on this event.
        useAuthStore.setState({ error: payload.storageError ?? null });
        // A callback can persist a valid OAuth token while its immediate user
        // lookup times out. Re-read local state so it becomes
        // `pending-verification`; App will retry verification only after the
        // login frame has painted. Definitive sign-out events skip this path.
        if (oauthCallbackExpected && payload.pendingVerification) {
          void useAuthStore.getState().bootstrapSession();
        }
      }
      useAuthStore.getState().finishOAuthFlow();
    },
    [setUser],
  );

  useTauriEvent(onAuthStateChanged, handleAuthEvent, [handleAuthEvent]);

  const handleAuthStorageErrorCleared = useCallback((clearedError: string) => {
    if (useAuthStore.getState().error === clearedError) {
      useAuthStore.setState({ error: null });
    }
  }, []);

  useTauriEvent(onAuthStorageErrorCleared, handleAuthStorageErrorCleared, [handleAuthStorageErrorCleared]);

  const handleSettingsSynced = useCallback(
    (result: SettingsPersistence) => {
      applySettings(result.settings, result.synced);
    },
    [applySettings],
  );

  useTauriEvent(onSettingsSynced, handleSettingsSynced, [handleSettingsSynced]);

  const handleSyncEvent = useCallback((payload: SyncStateChangedPayload) => {
    useAuthStore.getState().setSyncStatus(payload);
  }, []);

  useTauriEvent(onSyncStateChanged, handleSyncEvent, [handleSyncEvent]);

  // Re-verify token on window focus (at most once per 5 minutes)
  useEffect(() => {
    const RECHECK_INTERVAL = 5 * 60 * 1000;

    const handleVisibility = () => {
      if (document.visibilityState !== "visible") return;
      if (!useAuthStore.getState().isAuthenticated) return;

      const now = Date.now();
      if (now - lastCheckRef.current < RECHECK_INTERVAL) return;
      lastCheckRef.current = now;

      void refreshSession();
    };

    document.addEventListener("visibilitychange", handleVisibility);
    return () =>
      document.removeEventListener("visibilitychange", handleVisibility);
  }, [refreshSession]);
}
