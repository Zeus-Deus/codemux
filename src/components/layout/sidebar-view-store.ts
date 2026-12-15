import { create } from "zustand";
import { dbGetUiState, dbSetUiState } from "@/tauri/commands";

export type SidebarView = "activity" | "projects";

export const SIDEBAR_VIEW_UI_STATE_KEY = "sidebar.view";
export const SIDEBAR_FOLDED_PROJECTS_UI_STATE_KEY = "sidebar.projects.folded";
export const SIDEBAR_PLUGIN_LAYOUT_UI_STATE_KEY = "sidebar.pluginLayout";
export const SIDEBAR_PLUGIN_TREE_FOLDS_UI_STATE_KEY = "sidebar.pluginTree.folds";

export const DEFAULT_SIDEBAR_VIEW: SidebarView = "activity";

export function parseSidebarView(raw: string | null | undefined): SidebarView {
  return raw === "projects" ? "projects" : DEFAULT_SIDEBAR_VIEW;
}

function parseStringList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function parseFolded(raw: string | null | undefined): Record<string, true> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return {};
    const out: Record<string, true> = {};
    for (const path of parsed) {
      if (typeof path === "string" && path) out[path] = true;
    }
    return out;
  } catch {
    return {};
  }
}

interface SidebarViewStore {
  loaded: boolean;
  view: SidebarView;
  folded: Record<string, true>;
  pluginLayout: string | null;
  pluginTreeFolds: string[];
  load: () => Promise<void>;
  setView: (view: SidebarView) => void;
  toggleView: () => void;
  setFolded: (projectPath: string, folded: boolean) => void;
  setPluginLayout: (key: string | null) => void;
  setPluginTreeFolds: (folds: string[]) => void;
}

let loadPromise: Promise<void> | null = null;

function persistFolded(folded: Record<string, true>): void {
  dbSetUiState(
    SIDEBAR_FOLDED_PROJECTS_UI_STATE_KEY,
    JSON.stringify(Object.keys(folded)),
  ).catch(console.error);
}

export const useSidebarViewStore = create<SidebarViewStore>((set, get) => ({
  loaded: false,
  view: DEFAULT_SIDEBAR_VIEW,
  folded: {},
  pluginLayout: null,
  pluginTreeFolds: [],

  load: () => {
    if (loadPromise) return loadPromise;
    loadPromise = Promise.all([
      dbGetUiState(SIDEBAR_VIEW_UI_STATE_KEY).catch(() => null),
      dbGetUiState(SIDEBAR_FOLDED_PROJECTS_UI_STATE_KEY).catch(() => null),
      dbGetUiState(SIDEBAR_PLUGIN_LAYOUT_UI_STATE_KEY).catch(() => null),
      dbGetUiState(SIDEBAR_PLUGIN_TREE_FOLDS_UI_STATE_KEY).catch(() => null),
    ]).then(([rawView, rawFolded, rawLayout, rawTreeFolds]) => {
      if (get().loaded) return;
      set({
        loaded: true,
        view: parseSidebarView(rawView),
        folded: parseFolded(rawFolded),
        pluginLayout: rawLayout ? rawLayout : null,
        pluginTreeFolds: parseStringList(rawTreeFolds),
      });
    });
    return loadPromise;
  },

  setView: (view) => {
    if (get().view === view && get().loaded) return;
    set({ view, loaded: true });
    dbSetUiState(SIDEBAR_VIEW_UI_STATE_KEY, view).catch(console.error);
  },

  toggleView: () => {
    get().setView(get().view === "activity" ? "projects" : "activity");
  },

  setFolded: (projectPath, folded) => {
    const current = get().folded;
    if ((current[projectPath] === true) === folded) return;
    const next = { ...current };
    if (folded) next[projectPath] = true;
    else delete next[projectPath];
    set({ folded: next });
    persistFolded(next);
  },

  setPluginLayout: (key) => {
    set({ pluginLayout: key, loaded: true, ...(key !== null ? { view: "projects" as const } : {}) });
    dbSetUiState(SIDEBAR_PLUGIN_LAYOUT_UI_STATE_KEY, key ?? "").catch(console.error);
    if (key !== null) dbSetUiState(SIDEBAR_VIEW_UI_STATE_KEY, "projects").catch(console.error);
  },

  setPluginTreeFolds: (folds) => {
    set({ pluginTreeFolds: folds });
    dbSetUiState(SIDEBAR_PLUGIN_TREE_FOLDS_UI_STATE_KEY, JSON.stringify(folds)).catch(console.error);
  },
}));

export function __resetSidebarViewStoreForTests(): void {
  loadPromise = null;
  useSidebarViewStore.setState({
    loaded: false,
    view: DEFAULT_SIDEBAR_VIEW,
    folded: {},
    pluginLayout: null,
    pluginTreeFolds: [],
  });
}
