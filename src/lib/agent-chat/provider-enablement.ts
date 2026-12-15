import { useMemo } from "react";
import { useSettingsStore } from "@/stores/settings-store";
import type { AgentChatProviderKind } from "@/tauri/types";

export const DISABLED_PROVIDERS_SETTING = "providers.disabled";

const KNOWN: ReadonlySet<AgentChatProviderKind> = new Set<AgentChatProviderKind>([
  "claude", "codex", "cursor", "grok", "antigravity", "hermes", "acp", "opencode",
]);

export function parseDisabledProviders(raw: string | undefined): ReadonlySet<AgentChatProviderKind> {
  const out = new Set<AgentChatProviderKind>();
  for (const part of (raw ?? "").split(",")) {
    const id = part.trim() as AgentChatProviderKind;
    if (KNOWN.has(id)) out.add(id);
  }
  return out;
}

export function disabledProviders(): ReadonlySet<AgentChatProviderKind> {
  return parseDisabledProviders(useSettingsStore.getState().settings[DISABLED_PROVIDERS_SETTING]);
}

export function isProviderEnabled(provider: AgentChatProviderKind): boolean {
  return !disabledProviders().has(provider);
}

export const DEFAULT_CAPABLE_PROVIDERS: readonly AgentChatProviderKind[] = [
  "claude", "codex", "cursor", "grok", "antigravity", "opencode",
];

export function isLastDefaultProvider(
  provider: AgentChatProviderKind,
  disabled: ReadonlySet<AgentChatProviderKind> = disabledProviders(),
): boolean {
  return DEFAULT_CAPABLE_PROVIDERS.includes(provider) &&
    DEFAULT_CAPABLE_PROVIDERS.every((p) => p === provider || disabled.has(p));
}

export function setProviderEnabled(provider: AgentChatProviderKind, enabled: boolean): boolean {
  const next = new Set(disabledProviders());
  if (!enabled && isLastDefaultProvider(provider, next)) return false;
  if (enabled) next.delete(provider);
  else next.add(provider);
  useSettingsStore.getState().set(DISABLED_PROVIDERS_SETTING, [...next].sort().join(","));
  return true;
}

export function useDisabledProviders(): ReadonlySet<AgentChatProviderKind> {
  const raw = useSettingsStore((s) => s.settings[DISABLED_PROVIDERS_SETTING]);
  return useMemo(() => parseDisabledProviders(raw), [raw]);
}
