import { create } from "zustand";

interface PaneZoomStore {
  zoomedPaneBySurface: Record<string, string>;
  toggle: (surfaceId: string, paneId: string) => void;
  clear: (surfaceId: string) => void;
}

export const usePaneZoomStore = create<PaneZoomStore>((set) => ({
  zoomedPaneBySurface: {},
  toggle: (surfaceId, paneId) =>
    set((s) => {
      const next = { ...s.zoomedPaneBySurface };
      if (next[surfaceId] === paneId) delete next[surfaceId];
      else next[surfaceId] = paneId;
      return { zoomedPaneBySurface: next };
    }),
  clear: (surfaceId) =>
    set((s) => {
      if (!(surfaceId in s.zoomedPaneBySurface)) return s;
      const next = { ...s.zoomedPaneBySurface };
      delete next[surfaceId];
      return { zoomedPaneBySurface: next };
    }),
}));
