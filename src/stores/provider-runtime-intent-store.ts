import { create } from "zustand";

import type { AgentChatProviderKind } from "@/tauri/types";

type ProviderRuntimeIntent = Partial<Record<AgentChatProviderKind, true>>;

interface ProviderRuntimeIntentStore {
  providers: ProviderRuntimeIntent;
  observe: (provider: AgentChatProviderKind) => void;
  reset: () => void;
}

export const useProviderRuntimeIntent = create<ProviderRuntimeIntentStore>(
  (set) => ({
    providers: {},
    observe: (provider) =>
      set((state) =>
        state.providers[provider]
          ? state
          : { providers: { ...state.providers, [provider]: true } },
      ),
    reset: () => set({ providers: {} }),
  }),
);
