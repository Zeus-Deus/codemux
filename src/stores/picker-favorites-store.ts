import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import type { AgentChatProviderKind } from "@/tauri/types";

interface PickerFavoritesState {
  favorites: string[];

  toggle: (provider: AgentChatProviderKind, modelId: string) => void;

  isFavorite: (provider: AgentChatProviderKind, modelId: string) => boolean;

  getKey: (provider: AgentChatProviderKind, modelId: string) => string;
}

const STORAGE_KEY = "codemux:picker-favorites:v1";

export function pickerFavoriteKey(
  provider: AgentChatProviderKind,
  modelId: string,
): string {
  return `${provider}::${modelId}`;
}

export const usePickerFavorites = create<PickerFavoritesState>()(
  persist(
    (set, get) => ({
      favorites: [],

      getKey: (provider, modelId) => pickerFavoriteKey(provider, modelId),

      toggle: (provider, modelId) => {
        const key = pickerFavoriteKey(provider, modelId);
        const current = get().favorites;
        const next = current.includes(key)
          ? current.filter((k) => k !== key)
          : [...current, key].sort();
        set({ favorites: next });
      },

      isFavorite: (provider, modelId) => {
        const key = pickerFavoriteKey(provider, modelId);
        return get().favorites.includes(key);
      },
    }),
    {
      name: STORAGE_KEY,
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({ favorites: s.favorites }),
    },
  ),
);
