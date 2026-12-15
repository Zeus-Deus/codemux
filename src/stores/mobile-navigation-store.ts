import { create } from "zustand";

type MobileSheet = "tools" | "sessions" | "history" | "install" | null;

export const useMobileNavigationStore = create<{
  home: boolean;
  sheet: MobileSheet;
  setSheet: (sheet: MobileSheet) => void;
  search: string;
  filter: "all" | "attention" | "working" | "settled";
  scrollTop: number;
  setHome: (home: boolean) => void;
}>((set) => ({
  home: true,
  sheet: null,
  setSheet: (sheet) => set({ sheet }),
  search: "",
  filter: "all",
  scrollTop: 0,
  // A notification or palette selection may arrive with a picker open.
  setHome: (home) => set((s) => s.home === home && !s.sheet ? s : { home, sheet: null }),
}));
