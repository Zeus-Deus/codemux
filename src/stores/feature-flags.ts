import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";

import type { FeatureFlags } from "@/tauri/types";

interface FeatureFlagsStore {
  enableAgentChat: boolean;
  enableLazyWorkspaceCreation: boolean;
  /** True once the initial Tauri call has resolved. Consumers should
   *  guard against rendering flag-dependent affordances until `loaded`
   *  flips, so a flash-of-content doesn't appear on startup. */
  loaded: boolean;
  refresh: () => Promise<void>;
  setAgentChatEnabled: (enabled: boolean) => Promise<void>;
}

export const useFeatureFlags = create<FeatureFlagsStore>((set) => ({
  // Pre-refresh state must mirror the backend default (GUI on), not
  // the retired Beta default. Booting these `false` flashes the legacy
  // CLI chrome for the frames before `get_feature_flags` resolves.
  // `loaded` stays false so consumers that can wait still wait.
  enableAgentChat: true,
  enableLazyWorkspaceCreation: true,
  loaded: false,
  refresh: async () => {
    try {
      const flags = await invoke<FeatureFlags>("get_feature_flags");
      set({
        enableAgentChat: flags.enable_agent_chat,
        enableLazyWorkspaceCreation: flags.enable_lazy_workspace_creation,
        loaded: true,
      });
    } catch (err) {
      console.error("Failed to fetch feature flags:", err);
      // Fall back to the backend default (GUI on) rather than off: a
      // rejected invoke would otherwise strand a default-mode user in
      // the CLI chrome. Mark loaded so consumers stop waiting.
      set({ enableAgentChat: true, enableLazyWorkspaceCreation: true, loaded: true });
    }
  },
  setAgentChatEnabled: async (enabled: boolean) => {
    await invoke<void>("set_agent_chat_enabled", { enabled });
    set({
      enableAgentChat: enabled,
      enableLazyWorkspaceCreation: enabled,
    });
  },
}));

/**
 * App-level hook that fetches feature flags once on mount. Mount
 * exactly once (e.g. in `App.tsx`) — the underlying Zustand store is
 * a singleton, so additional mounts would trigger redundant Tauri
 * calls without changing behavior.
 */
export function useFeatureFlagsInit() {
  const refresh = useFeatureFlags((s) => s.refresh);
  useEffect(() => {
    void refresh();
  }, [refresh]);
}
