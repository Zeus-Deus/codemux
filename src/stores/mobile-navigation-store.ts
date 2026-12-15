import { create } from "zustand";

export const useMobileNavigationStore = create<{
  home: boolean;
  setHome: (home: boolean) => void;
}>((set) => ({ home: true, setHome: (home) => set({ home }) }));
