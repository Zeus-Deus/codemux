import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import {
  MCP_CODEMUX_SELF_ID,
  setMcpDisabledIds,
} from "@/tauri/commands";

interface McpState {
  disabledIds: string[];

  toggleDisabled: (id: string) => void;

  isDisabled: (id: string) => boolean;

  syncToBackend: () => Promise<void>;
}

const STORAGE_KEY = "codemux:mcp:v1";

export const useMcpStore = create<McpState>()(
  persist(
    (set, get) => ({
      disabledIds: [],

      toggleDisabled: (id) => {
        if (id === MCP_CODEMUX_SELF_ID) return;

        const current = get().disabledIds;
        const next = current.includes(id)
          ? current.filter((x) => x !== id)
          : [...current, id].sort();

        set({ disabledIds: next });
        void setMcpDisabledIds(next).catch((err) =>
          console.warn("[mcp] setMcpDisabledIds failed:", err),
        );
      },

      isDisabled: (id) => {
        if (id === MCP_CODEMUX_SELF_ID) return false;
        return get().disabledIds.includes(id);
      },

      syncToBackend: async () => {
        try {
          await setMcpDisabledIds(get().disabledIds);
        } catch (err) {
          console.warn("[mcp] setMcpDisabledIds (sync) failed:", err);
        }
      },
    }),
    {
      name: STORAGE_KEY,
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({ disabledIds: s.disabledIds }),
    },
  ),
);
