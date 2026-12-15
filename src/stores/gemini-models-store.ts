import { useEffect } from "react";
import { create } from "zustand";

import type { LaunchModel } from "@/lib/launch-models";
import { listLaunchGeminiModels } from "@/tauri/commands";

interface GeminiModelsState {
  models: LaunchModel[] | null;
  error: string | null;
  refresh: () => Promise<void>;
}

export const useLaunchGeminiModels = create<GeminiModelsState>((set) => ({
  models: null,
  error: null,
  refresh: async () => {
    try {
      const result = await listLaunchGeminiModels();
      set({
        models: result.map((m) => ({ id: m.id, label: m.label })),
        error: null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("[gemini-models] refresh failed:", err);
      set({ error: message });
    }
  },
}));

export function useLaunchGeminiModelsInit(): void {
  const refresh = useLaunchGeminiModels((s) => s.refresh);
  useEffect(() => {
    if (useLaunchGeminiModels.getState().models !== null) return;
    void refresh();
  }, [refresh]);
}
