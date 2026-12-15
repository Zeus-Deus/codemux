import { useEffect } from "react";
import { create } from "zustand";

import { getFeatureFlags, setAgentChatEnabled } from "@/tauri/desktop";

interface FeatureFlagsStore {
  enableAgentChat: boolean;
  enableLazyWorkspaceCreation: boolean;
  loaded: boolean;
  refresh: () => Promise<void>;
  setAgentChatEnabled: (enabled: boolean) => Promise<void>;
}

export const useFeatureFlags = create<FeatureFlagsStore>((set) => ({
  enableAgentChat: true,
  enableLazyWorkspaceCreation: true,
  loaded: false,
  refresh: async () => {
    try {
      const flags = await getFeatureFlags();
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
    await setAgentChatEnabled(enabled);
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
