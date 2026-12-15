import { create } from "zustand";
import type { AuthUser } from "@/tauri/types";
import {
  bootstrapSession as bootstrapSessionCmd,
  refreshSession as refreshSessionCmd,
  getSyncStatus as getSyncStatusCmd,
  startOauthFlow as startOauthFlowCmd,
  signinEmail as signinEmailCmd,
  signupEmail as signupEmailCmd,
  signOut as signOutCmd,
  type SyncStatus,
} from "@/tauri/commands";
import type { AuthSessionStatus } from "@/tauri/types";
import {
  DEFAULT_SETTINGS,
  useSyncedSettingsStore,
} from "@/stores/synced-settings-store";
import { useProviderRuntimeIntent } from "@/stores/provider-runtime-intent-store";
import { resetProviderCapabilities } from "@/stores/provider-capabilities-store";
import { toast } from "@/lib/toast";

export type AuthMethod = "email" | "github" | null;

function resetProviderScopedStateOnIdentityChange(
  currentUser: AuthUser | null,
  nextUser: AuthUser | null,
): void {
  if (currentUser?.id !== nextUser?.id) {
    useProviderRuntimeIntent.getState().reset();
  }
  if (currentUser !== null && nextUser === null) {
    resetProviderCapabilities();
  }
}

let refreshSessionInFlight: Promise<void> | null = null;

let sessionEpoch = 0;

function invalidateInFlightSessionRefresh(): void {
  sessionEpoch += 1;
  refreshSessionInFlight = null;
}

export const OAUTH_TIMEOUT_MS = 5 * 60 * 1000;
export const OAUTH_TIMEOUT_ERROR = "GitHub sign-in timed out. Try again.";
export const OAUTH_CALLBACK_GRACE_MS = 60 * 1000;

let oauthTimeout: ReturnType<typeof setTimeout> | null = null;
let oauthCallbackTimeout: ReturnType<typeof setTimeout> | null = null;

function clearOAuthTimeout(): void {
  if (oauthTimeout !== null) clearTimeout(oauthTimeout);
  oauthTimeout = null;
}

function clearOAuthCallbackTimeout(): void {
  if (oauthCallbackTimeout !== null) clearTimeout(oauthCallbackTimeout);
  oauthCallbackTimeout = null;
}

interface AuthStore {
  user: AuthUser | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  isSigningIn: boolean;
  oauthPending: boolean;
  oauthCallbackExpected: boolean;
  error: string | null;
  sessionStatus: AuthSessionStatus;

  syncAvailable: boolean;
  authMethod: AuthMethod;

  checkAuth: () => Promise<void>;
  bootstrapSession: () => Promise<void>;
  refreshSession: () => Promise<void>;
  startOAuthFlow: () => Promise<void>;
  cancelOAuthFlow: () => void;
  finishOAuthFlow: () => void;
  signInEmail: (email: string, password: string) => Promise<void>;
  signUpEmail: (
    email: string,
    password: string,
    name: string,
  ) => Promise<void>;
  signOut: () => Promise<void>;
  setUser: (user: AuthUser | null) => void;
  setSyncStatus: (status: SyncStatus) => void;
  refreshSyncStatus: () => Promise<void>;
  clearError: () => void;
}

export const useAuthStore = create<AuthStore>((set, get) => ({
  user: null,
  isAuthenticated: false,
  isLoading: true,
  isSigningIn: false,
  oauthPending: false,
  oauthCallbackExpected: false,
  error: null,
  sessionStatus: "signed-out",
  syncAvailable: false,
  authMethod: null,

  bootstrapSession: async () => {
    set({ isLoading: true, error: null });
    try {
      const session = await bootstrapSessionCmd();
      resetProviderScopedStateOnIdentityChange(get().user, session.user);
      useSyncedSettingsStore.getState().replaceSessionSettings(session.settings);
      set({
        user: session.user,
        isAuthenticated: session.authenticated,
        isLoading: false,
        syncAvailable: session.authenticated,
        authMethod: session.authMethod,
        sessionStatus: session.status,
      });
    } catch (error) {
      resetProviderScopedStateOnIdentityChange(get().user, null);
      useSyncedSettingsStore.getState().replaceSessionSettings(DEFAULT_SETTINGS);
      set({
        user: null,
        isAuthenticated: false,
        isLoading: false,
        syncAvailable: false,
        authMethod: null,
        sessionStatus: "signed-out",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },

  refreshSession: () => {
    if (refreshSessionInFlight) return refreshSessionInFlight;
    const request = (async () => {
      const flightEpoch = sessionEpoch;
      const startingUserId = get().user?.id ?? null;
      const settingsToken = useSyncedSettingsStore
        .getState()
        .remoteReconcileToken();
      try {
        const session = await refreshSessionCmd();
        if (flightEpoch !== sessionEpoch) return;
        resetProviderScopedStateOnIdentityChange(get().user, session.user);
        if ((session.user?.id ?? null) !== startingUserId) {
          useSyncedSettingsStore
            .getState()
            .replaceSessionSettings(session.settings);
        } else {
          useSyncedSettingsStore
            .getState()
            .reconcileRemoteSettings(session.settings, settingsToken, session.status === "verified");
        }
        set({
          user: session.user,
          isAuthenticated: session.authenticated,
          isLoading: false,
          syncAvailable: session.authenticated,
          authMethod: session.authMethod,
          sessionStatus: session.status,
        });
      } catch (error) {
        if (flightEpoch !== sessionEpoch) return;
        set((state) => ({
          isLoading: false,
          sessionStatus:
            state.sessionStatus === "pending-verification"
              ? state.sessionStatus
              : state.isAuthenticated
                ? "offline"
                : "signed-out",
          error: error instanceof Error ? error.message : String(error),
        }));
      } finally {
        useSyncedSettingsStore
          .getState()
          .finishRemoteReconcile(settingsToken);
      }
    })().finally(() => {
      if (refreshSessionInFlight === request) refreshSessionInFlight = null;
    });
    refreshSessionInFlight = request;
    return request;
  },

  checkAuth: async () => {
    await get().refreshSession();
  },

  startOAuthFlow: async () => {
    clearOAuthTimeout();
    clearOAuthCallbackTimeout();
    set({ oauthPending: true, oauthCallbackExpected: true, error: null });
    try {
      await startOauthFlowCmd();
      clearOAuthTimeout();
      clearOAuthCallbackTimeout();
      oauthCallbackTimeout = setTimeout(() => {
        oauthCallbackTimeout = null;
        set({ oauthCallbackExpected: false });
      }, OAUTH_TIMEOUT_MS + OAUTH_CALLBACK_GRACE_MS);
      if (!get().oauthPending) return;
      oauthTimeout = setTimeout(() => {
        oauthTimeout = null;
        if (get().oauthPending) {
          set({ oauthPending: false, error: OAUTH_TIMEOUT_ERROR });
        }
      }, OAUTH_TIMEOUT_MS);
    } catch (err) {
      set({
        oauthPending: false,
        oauthCallbackExpected: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },

  cancelOAuthFlow: () => {
    clearOAuthTimeout();
    set({ oauthPending: false, error: null });
  },

  finishOAuthFlow: () => {
    clearOAuthTimeout();
    clearOAuthCallbackTimeout();
    set({
      isSigningIn: false,
      oauthPending: false,
      oauthCallbackExpected: false,
    });
  },

  signInEmail: async (email, password) => {
    set({ isSigningIn: true, error: null });
    try {
      const resp = await signinEmailCmd(email, password);
      invalidateInFlightSessionRefresh();
      resetProviderScopedStateOnIdentityChange(get().user, resp.user);
      if (get().user?.id !== resp.user.id) {
        useSyncedSettingsStore
          .getState()
          .replaceSessionSettings(DEFAULT_SETTINGS);
      }
      set({
        user: resp.user,
        isAuthenticated: true,
        isSigningIn: false,
        sessionStatus: "local",
      });
      await get().refreshSession();
    } catch (err) {
      set({
        isSigningIn: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },

  signUpEmail: async (email, password, name) => {
    set({ isSigningIn: true, error: null });
    try {
      await signupEmailCmd(email, password, name);
      set({ isSigningIn: false });
    } catch (err) {
      set({
        isSigningIn: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },

  signOut: async () => {
    try {
      await signOutCmd();
    } catch {
      const message = "Your session is still active. Try signing out again.";
      set({ error: message });
      toast.error("Couldn't sign out", { description: message });
      return;
    }
    invalidateInFlightSessionRefresh();
    clearOAuthTimeout();
    clearOAuthCallbackTimeout();
    resetProviderScopedStateOnIdentityChange(get().user, null);
    useSyncedSettingsStore.getState().replaceSessionSettings(DEFAULT_SETTINGS);
    set({
      user: null,
      isAuthenticated: false,
      isSigningIn: false,
      oauthPending: false,
      oauthCallbackExpected: false,
      syncAvailable: false,
      authMethod: null,
      sessionStatus: "signed-out",
    });
  },

  setUser: (user) => {
    if (get().user?.id !== user?.id) {
      invalidateInFlightSessionRefresh();
    }
    resetProviderScopedStateOnIdentityChange(get().user, user);
    if (user) {
      clearOAuthTimeout();
      clearOAuthCallbackTimeout();
      set({
        user,
        isAuthenticated: true,
        isSigningIn: false,
        oauthPending: false,
        oauthCallbackExpected: false,
        sessionStatus: "local",
      });
    } else {
      set({ user: null, isAuthenticated: false, sessionStatus: "signed-out" });
    }
  },

  setSyncStatus: (status) =>
    set({ syncAvailable: status.syncAvailable, authMethod: status.authMethod }),

  refreshSyncStatus: async () => {
    try {
      const status = await getSyncStatusCmd();
      set({
        syncAvailable: status.syncAvailable,
        authMethod: status.authMethod,
      });
    } catch {
      void get();
    }
  },

  clearError: () => set({ error: null }),
}));
