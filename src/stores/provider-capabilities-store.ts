import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { useProviderHealth } from "@/stores/provider-health-store";
import { listChatProviderCapabilities } from "@/tauri/commands";
import type {
  AgentChatProviderKind,
  ProviderChatCapabilities,
  ProviderHealthReport,
} from "@/tauri/types";

export const CURSOR_CAPABILITY_TTL_MS = 5 * 60 * 1000;

export const CURSOR_CAPABILITY_REFRESH_MS =
  CURSOR_CAPABILITY_TTL_MS + 60 * 1000;

export const GROK_CAPABILITY_REFRESH_MS = CURSOR_CAPABILITY_REFRESH_MS;

export const ANTIGRAVITY_CAPABILITY_REFRESH_MS = CURSOR_CAPABILITY_REFRESH_MS;

export function shouldRefreshCursorCapabilities(
  health: ProviderHealthReport | null,
): boolean {
  return health?.installed !== false;
}

export function shouldRefreshGrokCapabilities(
  health: ProviderHealthReport | null,
): boolean {
  return health?.installed !== false;
}

export function shouldRefreshAntigravityCapabilities(
  health: ProviderHealthReport | null,
): boolean {
  return health?.installed !== false && !health?.login_command;
}

function shouldReharvestCapabilities(
  provider: AgentChatProviderKind,
): boolean {
  const health = useProviderHealth.getState().slots[provider]?.report ?? null;
  if (provider === "cursor") return shouldRefreshCursorCapabilities(health);
  if (provider === "grok") return shouldRefreshGrokCapabilities(health);
  if (provider === "antigravity") {
    return shouldRefreshAntigravityCapabilities(health);
  }
  return true;
}

interface ProviderCapabilitiesStore {
  claude: ProviderChatCapabilities | null;
  codex: ProviderChatCapabilities | null;
  cursor: ProviderChatCapabilities | null;
  grok: ProviderChatCapabilities | null;
  antigravity: ProviderChatCapabilities | null;
  opencode: ProviderChatCapabilities | null;
  claudeError: string | null;
  codexError: string | null;
  cursorError: string | null;
  grokError: string | null;
  antigravityError: string | null;
  opencodeError: string | null;
  loadedProviders: Partial<Record<AgentChatProviderKind, boolean>>;
  refresh: (provider: AgentChatProviderKind) => Promise<void>;
  accountCatalogs: Record<string, AccountCatalog>;
  refreshAccount: (provider: "codex", accountId: string, force?: boolean) => Promise<void>;
}

export interface AccountCatalog {
  caps: ProviderChatCapabilities | null;
  error: string | null;
}

export const accountCatalogKey = (provider: string, accountId: string) => `${provider}:${accountId}`;

const providerRefreshInFlight = new Map<
  AgentChatProviderKind,
  Promise<void>
>();
const providerIntentRefreshedAt = new Map<AgentChatProviderKind, number>();
const accountRefreshInFlight = new Map<string, Promise<void>>();
let providerResetEpoch = 0;
let codexResetEpoch = 0;
const INTENT_REHARVEST_INTERVAL_MS: Partial<
  Record<AgentChatProviderKind, number>
> = {
  cursor: CURSOR_CAPABILITY_REFRESH_MS,
  grok: GROK_CAPABILITY_REFRESH_MS,
  antigravity: ANTIGRAVITY_CAPABILITY_REFRESH_MS,
  hermes: Infinity,
};
export const PROVIDER_CAPABILITIES_STORAGE_KEY =
  "codemux:provider-capabilities:v1";

export const useProviderCapabilities = create<ProviderCapabilitiesStore>()(
  persist(
    (set) => ({
      claude: null,
      codex: null,
      cursor: null,
      grok: null,
      antigravity: null,
      opencode: null,
      claudeError: null,
      codexError: null,
      cursorError: null,
      grokError: null,
      antigravityError: null,
      opencodeError: null,
      loadedProviders: {},
      accountCatalogs: {},
      refreshAccount: (provider, accountId, force = false) => {
        const key = accountCatalogKey(provider, accountId);
        const existing = accountRefreshInFlight.get(key);
        if (existing) return existing;
        const startedEpoch = providerResetEpoch;
        const settle = (catalog: AccountCatalog) => {
          if (providerResetEpoch !== startedEpoch) return;
          set((state) => ({ accountCatalogs: { ...state.accountCatalogs, [key]: catalog } }));
        };
        const request = listChatProviderCapabilities(provider, force, accountId)
          .then((caps) => settle({ caps, error: null }))
          .catch((err) => settle({ caps: null, error: err instanceof Error ? err.message : String(err) }))
          .finally(() => {
            if (accountRefreshInFlight.get(key) === request) accountRefreshInFlight.delete(key);
          });
        accountRefreshInFlight.set(key, request);
        return request;
      },
      refresh: (provider) => {
        if (provider === "hermes" || provider === "acp") return Promise.resolve();
        const existing = providerRefreshInFlight.get(provider);
        if (existing) return existing;

        set((state) => ({
          loadedProviders: {
            ...state.loadedProviders,
            [provider]: false,
          },
        }));

        const startedEpoch = providerResetEpoch;
        const startedCodexEpoch = codexResetEpoch;
        const isCurrent = () => providerResetEpoch === startedEpoch &&
          (provider !== "codex" || codexResetEpoch === startedCodexEpoch);
        const request = (async () => {
          try {
            const caps = await (provider === "codex"
              ? listChatProviderCapabilities(provider, true)
              : listChatProviderCapabilities(provider));
            if (!isCurrent()) return;
            set((state) => storeOk(state, provider, caps));
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error(
              `[provider-capabilities] refresh(${provider}) failed:`,
              err,
            );
            if (!isCurrent()) return;
            set((state) => storeErr(state, provider, message));
          }
        })().finally(() => {
          if (isCurrent()) {
            set((state) => ({
              loadedProviders: {
                ...state.loadedProviders,
                [provider]: true,
              },
            }));
          }
          if (providerRefreshInFlight.get(provider) === request) {
            providerRefreshInFlight.delete(provider);
          }
        });
        providerRefreshInFlight.set(provider, request);
        return request;
      },
    }),
    {
      name: PROVIDER_CAPABILITIES_STORAGE_KEY,
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({
        claude: state.claude,
        codex: state.codex,
        cursor: state.cursor,
        grok: state.grok,
        antigravity: state.antigravity,
        opencode: state.opencode,
      }),
    },
  ),
);

export function refreshProviderCapabilitiesForIntent(
  provider: AgentChatProviderKind,
): Promise<void> {
  if (provider === "acp") return Promise.resolve();
  const healthRefresh = useProviderHealth.getState().refresh(provider).then(() => {});
  const lastRefresh = providerIntentRefreshedAt.get(provider);
  const reharvestAfterMs = INTENT_REHARVEST_INTERVAL_MS[provider];
  const refreshStillFresh =
    lastRefresh !== undefined &&
    (reharvestAfterMs === undefined ||
      Date.now() - lastRefresh < reharvestAfterMs);
  if (refreshStillFresh) return healthRefresh;
  if (lastRefresh !== undefined && !shouldReharvestCapabilities(provider)) {
    return healthRefresh;
  }
  return Promise.all([
    healthRefresh,
    useProviderCapabilities.getState().refresh(provider),
  ]).then(() => {
    const state = useProviderCapabilities.getState();
    if (selectCapabilities(state, provider) && !selectError(state, provider)) {
      providerIntentRefreshedAt.set(provider, Date.now());
    } else {
      providerIntentRefreshedAt.delete(provider);
    }
  });
}

export function _resetProviderCapabilityIntentForTests(): void {
  providerIntentRefreshedAt.clear();
}

export function resetProviderCapabilities(): void {
  providerResetEpoch += 1;
  providerRefreshInFlight.clear();
  providerIntentRefreshedAt.clear();
  accountRefreshInFlight.clear();
  useProviderCapabilities.setState({
    accountCatalogs: {},
    claude: null,
    codex: null,
    cursor: null,
    grok: null,
    antigravity: null,
    opencode: null,
    claudeError: null,
    codexError: null,
    cursorError: null,
    grokError: null,
    antigravityError: null,
    opencodeError: null,
    loadedProviders: {},
  });
  useProviderCapabilities.persist.clearStorage();
}

export function invalidateCodexCapabilities(): void {
  codexResetEpoch += 1;
  providerRefreshInFlight.delete("codex");
  providerIntentRefreshedAt.delete("codex");
  useProviderCapabilities.setState((state) => ({
    codex: null,
    codexError: null,
    loadedProviders: { ...state.loadedProviders, codex: false },
  }));
}

export function selectCapabilities(
  state: ProviderCapabilitiesStore,
  provider: AgentChatProviderKind,
): ProviderChatCapabilities | null {
  switch (provider) {
    case "claude":
      return state.claude;
    case "codex":
      return state.codex;
    case "cursor":
      return state.cursor;
    case "acp":
    case "hermes":
      return null;
    case "grok":
      return state.grok;
    case "antigravity":
      return state.antigravity;
    case "opencode":
      return state.opencode;
  }
}

export function selectError(
  state: ProviderCapabilitiesStore,
  provider: AgentChatProviderKind,
): string | null {
  switch (provider) {
    case "claude":
      return state.claudeError;
    case "codex":
      return state.codexError;
    case "cursor":
      return state.cursorError;
    case "acp":
    case "hermes":
      return null;
    case "grok":
      return state.grokError;
    case "antigravity":
      return state.antigravityError;
    case "opencode":
      return state.opencodeError;
  }
}

export function selectProviderCapabilitiesLoaded(
  state: ProviderCapabilitiesStore,
  provider: AgentChatProviderKind,
): boolean {
  return state.loadedProviders[provider] === true;
}

/** Convenience selector: find a model by id within a provider's list.
 *
 *  One deliberate exception to the strict-match rule: the literal id
 *  `"default"`. The roster used to lead with a `"default"` alias row,
 *  so persisted drafts and thread records commonly store that id. The
 *  backend now folds the alias out of the roster whenever a concrete
 *  twin exists (`dedupe_default_alias`), which would leave those
 *  persisted ids dangling. When `"default"` is absent, `models[0]` is
 *  guaranteed to be the concrete model the alias resolved to, so we
 *  fall back to it. Any other unknown id still returns `null` — only
 *  the historical alias gets this treatment. */
export function selectModel(
  caps: ProviderChatCapabilities | null,
  modelId: string | null | undefined,
) {
  if (!caps || !modelId) return null;
  const found = caps.models.find((m) => m.id === modelId) ?? null;
  if (!found && modelId === "default") {
    return caps.models[0] ?? null;
  }
  return found;
}

function storeOk(
  state: ProviderCapabilitiesStore,
  provider: AgentChatProviderKind,
  caps: ProviderChatCapabilities,
): Partial<ProviderCapabilitiesStore> {
  switch (provider) {
    case "claude":
      return { claude: caps, claudeError: null };
    case "codex":
      return { codex: caps, codexError: null };
    case "cursor":
      return { cursor: caps, cursorError: null };
    case "grok":
      return { grok: caps, grokError: null };
    case "antigravity":
      return { antigravity: caps, antigravityError: null };
    case "opencode":
      return { opencode: caps, opencodeError: null };
  }
  return state;
}

function storeErr(
  state: ProviderCapabilitiesStore,
  provider: AgentChatProviderKind,
  message: string,
): Partial<ProviderCapabilitiesStore> {
  switch (provider) {
    case "claude":
      return { claudeError: message };
    case "codex":
      return { codexError: message };
    case "cursor":
      return { cursorError: message };
    case "grok":
      return { grokError: message };
    case "antigravity":
      return { antigravityError: message };
    case "opencode":
      return { opencodeError: message };
  }
  return state;
}
