import { useEffect } from "react";
import { create } from "zustand";

import { getPresetAvailability } from "@/tauri/commands";

interface PresetAvailabilityStore {
  installed: Record<string, boolean>;
  refresh: () => Promise<void>;
}

export const usePresetAvailabilityStore = create<PresetAvailabilityStore>(
  (set) => ({
    installed: {},
    refresh: () =>
      getPresetAvailability()
        .then((installed) => set({ installed }))
        .catch((err) => {
          console.warn("[preset-availability] probe failed:", err);
        }),
  }),
);

export function usePresetAvailability(active: boolean): Record<string, boolean> {
  const installed = usePresetAvailabilityStore((s) => s.installed);
  const refresh = usePresetAvailabilityStore((s) => s.refresh);
  useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);
  return installed;
}

export function isPresetInstalled(
  installed: Record<string, boolean>,
  presetId: string,
): boolean {
  return installed[presetId] !== false;
}
