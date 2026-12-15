import { create } from "zustand";
import { dbGetUiState, dbSetUiState } from "@/tauri/commands";

export interface ProjectAppearance {
  customColor: string | null;
  imageUrl: string | null;
  imageVersion: string | null;
}

export const EMPTY_APPEARANCE: ProjectAppearance = Object.freeze({
  customColor: null,
  imageUrl: null,
  imageVersion: null,
});

const colorKey = (path: string) => `project.color:${path}`;
const imageKey = (path: string) => `project.image:${path}`;
const imageVersionKey = (path: string) => `project.image.v:${path}`;

interface ProjectAppearanceStore {
  byPath: Record<string, ProjectAppearance>;
  load: (projectPath: string) => Promise<void>;
  setColor: (projectPath: string, color: string | null) => void;
  setImage: (projectPath: string, value: string | null) => void;
}

const loadStarted = new Set<string>();

const writtenFields = new Map<string, Set<keyof ProjectAppearance>>();

function markWritten(projectPath: string, ...fields: (keyof ProjectAppearance)[]) {
  const set = writtenFields.get(projectPath) ?? new Set();
  for (const field of fields) set.add(field);
  writtenFields.set(projectPath, set);
}

export const useProjectAppearanceStore = create<ProjectAppearanceStore>(
  (set) => ({
    byPath: {},

    load: async (projectPath) => {
      if (loadStarted.has(projectPath)) return;
      loadStarted.add(projectPath);
      const [color, image, version] = await Promise.all([
        dbGetUiState(colorKey(projectPath)).catch(() => null),
        dbGetUiState(imageKey(projectPath)).catch(() => null),
        dbGetUiState(imageVersionKey(projectPath)).catch(() => null),
      ]);
      set((s) => {
        const existing = s.byPath[projectPath] ?? EMPTY_APPEARANCE;
        const written = writtenFields.get(projectPath);
        const merged: ProjectAppearance = {
          customColor: written?.has("customColor")
            ? existing.customColor
            : color || null,
          imageUrl: written?.has("imageUrl") ? existing.imageUrl : image || null,
          imageVersion: written?.has("imageVersion")
            ? existing.imageVersion
            : version || null,
        };
        if (
          merged.customColor === existing.customColor &&
          merged.imageUrl === existing.imageUrl &&
          merged.imageVersion === existing.imageVersion &&
          s.byPath[projectPath]
        ) {
          return s;
        }
        return { byPath: { ...s.byPath, [projectPath]: merged } };
      });
    },

    setColor: (projectPath, color) => {
      markWritten(projectPath, "customColor");
      set((s) => ({
        byPath: {
          ...s.byPath,
          [projectPath]: {
            ...(s.byPath[projectPath] ?? EMPTY_APPEARANCE),
            customColor: color,
          },
        },
      }));
      dbSetUiState(colorKey(projectPath), color ?? "").catch(console.error);
    },

    setImage: (projectPath, value) => {
      const version = value ? String(Date.now()) : null;
      markWritten(projectPath, "imageUrl", "imageVersion");
      set((s) => ({
        byPath: {
          ...s.byPath,
          [projectPath]: {
            ...(s.byPath[projectPath] ?? EMPTY_APPEARANCE),
            imageUrl: value,
            imageVersion: version,
          },
        },
      }));
      dbSetUiState(imageKey(projectPath), value ?? "").catch(console.error);
      dbSetUiState(imageVersionKey(projectPath), version ?? "").catch(
        console.error,
      );
    },
  }),
);

export function __resetProjectAppearanceStoreForTests() {
  loadStarted.clear();
  writtenFields.clear();
  useProjectAppearanceStore.setState({ byPath: {} });
}
