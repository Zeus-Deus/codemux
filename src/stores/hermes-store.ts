import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  getHermesBinding,
  getHermesCatalog,
  listHermesProfiles,
  type HermesCatalog,
  type HermesProfile,
} from "@/tauri/hermes";
import { useSettingsStore } from "./settings-store";

export type { HermesCatalog, HermesProfile } from "@/tauri/hermes";

export const hermesProfileKey = (p: HermesProfile) => JSON.stringify([p.host, p.installation, p.root, p.home, p.identity]);
export const HERMES_DEFAULT_PROFILE_SETTING = "hermes.default_profile";
export function pickHermesProfile(profiles: HermesProfile[], project: string): HermesProfile | null {
  const preferred = useHermes.getState().preferred[project];
  const remembered = preferred && profiles.find(p => hermesProfileKey(p) === hermesProfileKey(preferred));
  if (remembered) return remembered;
  const id = useSettingsStore.getState().settings[HERMES_DEFAULT_PROFILE_SETTING];
  const configured = id && profiles.find(p => p.id === id);
  if (configured) return configured;
  return profiles.length === 1 ? profiles[0] : null;
}
export const hermesModelUnavailable = (id: string) => id.startsWith("custom:") && id.slice(7).includes(":");
interface CatalogSlot { loading: boolean; error: string | null; value: HermesCatalog | null }
interface HermesStore {
  selections: Record<string, HermesProfile>;
  preferred: Record<string, HermesProfile>;
  fixed: Record<string, boolean>;
  modes: Record<string, string>;
  catalogs: Record<string, CatalogSlot>;
  profiles: HermesProfile[] | null;
  loadProfiles: (force?: boolean) => Promise<HermesProfile[]>;
  select: (thread: string, project: string, profile: HermesProfile, remember?: boolean) => void;
  restore: (thread: string) => Promise<void>;
  refresh: (profile: HermesProfile) => Promise<void>;
}
const generations = new Map<string, number>();
let latestProfiles: Promise<HermesProfile[]>;
let listingProfiles = false;
export const useHermes = create<HermesStore>()(persist((set, get) => ({
  selections: {}, preferred: {}, fixed: {}, modes: {}, catalogs: {}, profiles: null,
  loadProfiles(force = false) {
    if (listingProfiles && !force) return latestProfiles;
    const request: Promise<HermesProfile[]> = listHermesProfiles().then(
      profiles => {
        if (request !== latestProfiles) return latestProfiles;
        set({ profiles });
        return profiles;
      },
      error => {
        if (request !== latestProfiles) return latestProfiles;
        throw error;
      },
    ).finally(() => {
      if (request === latestProfiles) listingProfiles = false;
    });
    latestProfiles = request;
    listingProfiles = true;
    return request;
  },
  select(thread, project, profile, remember = true) {
    if (get().fixed[thread]) return;
    set(s => {
      const modes = {...s.modes};
      if (!s.selections[thread] || hermesProfileKey(s.selections[thread]) !== hermesProfileKey(profile)) delete modes[thread];
      return { selections: { ...s.selections, [thread]: profile }, preferred: remember ? { ...s.preferred, [project]: profile } : s.preferred, modes };
    });
  },
  async restore(thread) {
    const binding = await getHermesBinding(thread);
    if (binding) set(s => ({ selections: { ...s.selections, [thread]: binding.profile }, fixed: { ...s.fixed, [thread]: true }, modes: binding.permission_mode ? { ...s.modes, [thread]: binding.permission_mode } : s.modes }));
  },
  async refresh(profile) {
    const key = hermesProfileKey(profile);
    const generation = (generations.get(key) ?? 0) + 1;
    generations.set(key, generation);
    set(s => ({ catalogs: { ...s.catalogs, [key]: { loading: true, error: null, value: s.catalogs[key]?.value ?? null } } }));
    try {
      const value = await getHermesCatalog(profile);
      if (generations.get(key) !== generation) return;
      set(s => ({ catalogs: { ...s.catalogs, [key]: { loading: false, error: null, value } } }));
    } catch (error) {
      if (generations.get(key) !== generation) return;
      set(s => ({ catalogs: { ...s.catalogs, [key]: { loading: false, error: String(error), value: null } } }));
    }
  },
}), { name: "codemux:hermes:v1", partialize: s => ({ selections: s.selections, preferred: s.preferred, modes: s.modes }) }));
