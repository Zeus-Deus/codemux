import { useMemo, useSyncExternalStore } from "react";
import { allKeybindEntries, type KeybindEntry } from "@/lib/keybind-registry";
import { subscribePluginKeybinds } from "@/contrib/keybinds";
import {
  useSyncedSettingsStore,
  selectKeyboardShortcuts,
} from "@/stores/synced-settings-store";

export interface ResolvedEntry extends KeybindEntry {
  activeKeys: string;
  isCustom: boolean;
}

export interface ResolvedKeybinds {
  keybindMap: Map<string, ResolvedEntry>;
  reverseMap: Map<string, string[]>;
  conflicts: Array<{ combo: string; ids: string[] }>;
  getKeysForAction: (id: string) => string;
  getActionForKeys: (keys: string) => string | null;
}

export function resolveKeybinds(
  overrides: Record<string, string>,
): ResolvedKeybinds {
  const keybindMap = new Map<string, ResolvedEntry>();
  const reverseMap = new Map<string, string[]>();

  for (const entry of allKeybindEntries()) {
    const hasOverride = !entry.native && entry.id in overrides;
    const activeKeys = hasOverride ? overrides[entry.id] : entry.defaultKeys;
    const isCustom = hasOverride && overrides[entry.id] !== entry.defaultKeys;

    keybindMap.set(entry.id, { ...entry, activeKeys, isCustom });

    if (activeKeys) {
      const ids = reverseMap.get(activeKeys) ?? [];
      ids.push(entry.id);
      reverseMap.set(activeKeys, ids);
    }
  }

  const conflicts: Array<{ combo: string; ids: string[] }> = [];
  for (const [combo, ids] of reverseMap) {
    const composer = ids.filter((id) => keybindMap.get(id)?.when === "composer");
    const windowScoped = ids.filter((id) => keybindMap.get(id)?.when !== "composer");
    for (const scoped of [windowScoped, composer]) {
      if (scoped.length > 1) conflicts.push({ combo, ids: scoped });
    }
  }

  return {
    keybindMap,
    reverseMap,
    conflicts,
    getKeysForAction: (id) => keybindMap.get(id)?.activeKeys ?? "",
    getActionForKeys: (keys) => {
      const ids = reverseMap.get(keys);
      return ids?.[0] ?? null;
    },
  };
}

export function useResolvedKeybinds(): ResolvedKeybinds {
  const overrides = useSyncedSettingsStore(selectKeyboardShortcuts);
  const entries = useSyncExternalStore(subscribePluginKeybinds, allKeybindEntries, allKeybindEntries);
  return useMemo(() => resolveKeybinds(overrides), [overrides, entries]);
}
