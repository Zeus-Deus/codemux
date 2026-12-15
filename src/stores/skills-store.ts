import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { listSkills, type Skill } from "@/tauri/commands";

interface SkillsState {
  skills: Skill[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  adapterErrors: Array<{ provider: Skill["provider"]; message: string }>;
  loadedAt: number;
  includePlugins: boolean;
  disabledIds: string[];

  inventoryCache: Record<
    string,
    {
      skills: Skill[];
      adapterErrors: Array<{ provider: Skill["provider"]; message: string }>;
      loadedAt: number;
    }
  >;
  activeContextKey: string | null;
  inFlightContexts: Record<string, number>;
  nextRequestId: number;
  cacheGeneration: number;

  loadSkills: (projectRoot: string | null, force?: boolean) => Promise<void>;
  setIncludePlugins: (value: boolean) => void;
  setSkillsDisabled: (ids: string[], disabled: boolean) => void;
  invalidate: () => void;
}

export const TTL_MS = 60_000;

const STORAGE_KEY = "codemux:skills:v1";

export function migrateDisabledSkillIds(
  disabledIds: string[],
  skills: Skill[],
): string[] {
  if (disabledIds.length === 0) return disabledIds;
  const migrated = new Set(disabledIds);
  let changed = false;
  for (const skill of skills) {
    const preferenceId = skill.preferenceId;
    if (!preferenceId || preferenceId === skill.id || !migrated.has(skill.id)) {
      continue;
    }
    migrated.delete(skill.id);
    migrated.add(preferenceId);
    changed = true;
  }
  return changed ? [...migrated].sort() : disabledIds;
}

export const useSkillsStore = create<SkillsState>()(
  persist(
    (set, get) => ({
      skills: [],
      loaded: false,
      loading: false,
      error: null,
      adapterErrors: [],
      loadedAt: 0,
      includePlugins: true,
      disabledIds: [],
      inventoryCache: {},
      activeContextKey: null,
      inFlightContexts: {},
      nextRequestId: 1,
      cacheGeneration: 0,

      loadSkills: async (projectRoot, force = false) => {
        const state = get();
        const now = Date.now();
        const contextKey = JSON.stringify([
          projectRoot,
          state.includePlugins,
        ]);
        const cached = state.inventoryCache[contextKey];
        const fresh = cached && now - cached.loadedAt < TTL_MS;

        if (fresh && !force) {
          set({
            skills: cached.skills,
            adapterErrors: cached.adapterErrors,
            loaded: true,
            loading: false,
            error: null,
            loadedAt: cached.loadedAt,
            activeContextKey: contextKey,
          });
          return;
        }
        if (state.inFlightContexts[contextKey] !== undefined) {
          const sameVisibleContext = state.activeContextKey === contextKey;
          set({
            activeContextKey: contextKey,
            skills: cached?.skills ?? (sameVisibleContext ? state.skills : []),
            adapterErrors:
              cached?.adapterErrors ??
              (sameVisibleContext ? state.adapterErrors : []),
            loaded: Boolean(cached),
            loadedAt: cached?.loadedAt ?? 0,
            loading: true,
            error: null,
          });
          return;
        }

        const requestId = state.nextRequestId;
        const generation = state.cacheGeneration;
        const sameVisibleContext = state.activeContextKey === contextKey;
        set({
          activeContextKey: contextKey,
          skills: cached?.skills ?? (sameVisibleContext ? state.skills : []),
          adapterErrors:
            cached?.adapterErrors ??
            (sameVisibleContext ? state.adapterErrors : []),
          loaded: Boolean(cached),
          loadedAt: cached?.loadedAt ?? 0,
          loading: true,
          error: null,
          inFlightContexts: {
            ...state.inFlightContexts,
            [contextKey]: requestId,
          },
          nextRequestId: requestId + 1,
        });
        try {
          const response = await listSkills(
            projectRoot,
            get().includePlugins,
            force,
          );
          const inventory = Array.isArray(response)
            ? { skills: response as Skill[], errors: [] }
            : response;
          const loadedAt = Date.now();
          set((current) => {
            if (
              current.cacheGeneration !== generation ||
              current.inFlightContexts[contextKey] !== requestId
            ) {
              return {};
            }
            const inFlightContexts = { ...current.inFlightContexts };
            delete inFlightContexts[contextKey];
            const inventoryCache = {
              ...current.inventoryCache,
              [contextKey]: {
                skills: inventory.skills,
                adapterErrors: inventory.errors,
                loadedAt,
              },
            };
            if (current.activeContextKey !== contextKey) {
              return {
                inventoryCache,
                inFlightContexts,
                disabledIds: migrateDisabledSkillIds(
                  current.disabledIds,
                  inventory.skills,
                ),
              };
            }
            return {
              inventoryCache,
              inFlightContexts,
              skills: inventory.skills,
              adapterErrors: inventory.errors,
              loaded: true,
              loadedAt,
              loading: false,
              disabledIds: migrateDisabledSkillIds(
                current.disabledIds,
                inventory.skills,
              ),
            };
          });
        } catch (err) {
          set((current) => {
            if (
              current.cacheGeneration !== generation ||
              current.inFlightContexts[contextKey] !== requestId
            ) {
              return {};
            }
            const inFlightContexts = { ...current.inFlightContexts };
            delete inFlightContexts[contextKey];
            if (current.activeContextKey !== contextKey) {
              return { inFlightContexts };
            }
            return {
              inFlightContexts,
              loading: false,
              error: err instanceof Error ? err.message : String(err),
            };
          });
        }
      },

      setIncludePlugins: (value) => {
        if (get().includePlugins === value) return;
        set((state) => ({
          includePlugins: value,
          skills: [],
          adapterErrors: [],
          loaded: false,
          loading: false,
          loadedAt: 0,
          activeContextKey: null,
          inventoryCache: {},
          inFlightContexts: {},
          cacheGeneration: state.cacheGeneration + 1,
        }));
      },

      setSkillsDisabled: (ids, disabled) => {
        const next = new Set(get().disabledIds);
        for (const id of ids) {
          if (disabled) next.add(id);
          else next.delete(id);
        }
        set({ disabledIds: [...next].sort() });
      },

      invalidate: () => {
        set((state) => ({
          loaded: false,
          loading: false,
          loadedAt: 0,
          inventoryCache: {},
          inFlightContexts: {},
          cacheGeneration: state.cacheGeneration + 1,
        }));
      },
    }),
    {
      name: STORAGE_KEY,
      storage: createJSONStorage(() => window.localStorage),
      partialize: (s) => ({
        includePlugins: s.includePlugins,
        disabledIds: s.disabledIds,
      }),
    },
  ),
);

const EMPTY_SKILLS: Skill[] = [];
const activeSkillsCache = new WeakMap<Skill[], WeakMap<string[], Skill[]>>();

export const selectActiveSkills = (
  s: SkillsState,
  projectRoot?: string | null,
): Skill[] => {
  const contextKey = JSON.stringify([projectRoot, s.includePlugins]);
  const skills = projectRoot === undefined || s.activeContextKey === contextKey
    ? s.skills
    : s.inventoryCache[contextKey]?.skills ?? EMPTY_SKILLS;
  if (s.disabledIds.length === 0) return skills;
  let byDisabledIds = activeSkillsCache.get(skills);
  if (!byDisabledIds) {
    byDisabledIds = new WeakMap();
    activeSkillsCache.set(skills, byDisabledIds);
  }
  let active = byDisabledIds.get(s.disabledIds);
  if (!active) {
    const disabled = new Set(s.disabledIds);
    active = skills.filter((skill) => !disabled.has(skill.preferenceId ?? skill.id));
    byDisabledIds.set(s.disabledIds, active);
  }
  return active;
};
