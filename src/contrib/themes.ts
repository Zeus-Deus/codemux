import { useSyncExternalStore } from "react";
import { parseCustomTheme, type ThemeDefinition } from "@/lib/themes";
import { THEMES_AREA } from "@/sdk/areas";
import { registry } from "./registry";

const EMPTY: readonly ThemeDefinition[] = Object.freeze([]);
let cachedFor: readonly unknown[] | null = null;
let cached: readonly ThemeDefinition[] = EMPTY;

export function pluginThemes(): readonly ThemeDefinition[] {
  const items = registry.getArea(THEMES_AREA);
  if (items === cachedFor) return cached;
  cachedFor = items;
  const out: ThemeDefinition[] = [];
  for (const c of items) {
    const parsed = parseCustomTheme(c.data);
    if (!parsed) {
      console.warn(`[plugins] ${c.id}: theme data is not a valid theme; skipped`);
      continue;
    }
    const id = `plugin:${c.id}`;
    if (!out.some((t) => t.id === id)) out.push({ ...parsed, id });
  }
  cached = out.length ? out : EMPTY;
  return cached;
}

const subscribe = (fn: () => void) => registry.subscribeArea(THEMES_AREA, fn);

export function usePluginThemes(): readonly ThemeDefinition[] {
  return useSyncExternalStore(subscribe, pluginThemes, pluginThemes);
}

export function withPluginThemes(
  custom: ThemeDefinition[],
  plugin: readonly ThemeDefinition[],
): ThemeDefinition[] {
  return plugin.length === 0 ? custom : [...custom, ...plugin];
}
