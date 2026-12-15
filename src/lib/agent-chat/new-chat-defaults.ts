import {
  selectCapabilities,
  selectModel,
  useProviderCapabilities,
} from "@/stores/provider-capabilities-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useChatGptStore } from "@/stores/chatgpt-store";
import {
  providerReadiness,
  useProviderHealth,
  type ProviderReadiness,
} from "@/stores/provider-health-store";
import { defaultAccountSignedIn, useProviderAccounts } from "@/stores/provider-accounts-store";
import type { ProviderAccount } from "@/tauri/commands";
import type { AgentChatProviderKind, ProviderHealthReport } from "@/tauri/types";
import { defaultModelId } from "./capability-defaults";
import { DEFAULT_CAPABLE_PROVIDERS, disabledProviders } from "./provider-enablement";

export const AUTOMATIC_NEW_CHAT_PROVIDER: AgentChatProviderKind = "claude";

export const NEW_CHAT_DEFAULT_PROVIDERS: ReadonlyArray<AgentChatProviderKind> =
  DEFAULT_CAPABLE_PROVIDERS;

export const AUTOMATIC_PROVIDER_ORDER: ReadonlyArray<AgentChatProviderKind> = [
  "claude",
  "codex",
  "opencode",
  "cursor",
  "grok",
  "antigravity",
];

export function cliSignedOut(report: ProviderHealthReport): boolean {
  return providerReadiness(report) === "not_ready" && !!report.login_command;
}

export function newChatReadiness(
  provider: AgentChatProviderKind,
  report: ProviderHealthReport,
  accounts: ProviderAccount[] | null,
  defaults: Record<string, string>,
): ProviderReadiness {
  const readiness = providerReadiness(report);
  if (!accounts || readiness === "not_installed" ||
      (readiness === "not_ready" && !cliSignedOut(report))) return readiness;
  const signedIn = defaultAccountSignedIn(accounts, defaults, provider);
  if (signedIn === undefined) return readiness;
  return signedIn === true ? "ready" : signedIn === null ? "unverified" : "not_ready";
}

export function firstUsableProvider(
  off: ReadonlySet<AgentChatProviderKind> = disabledProviders(),
): AgentChatProviderKind | null {
  const readiness = cachedNewChatReadiness(off);
  return AUTOMATIC_PROVIDER_ORDER.find((p) => readiness(p) === "ready") ??
    AUTOMATIC_PROVIDER_ORDER.find((p) => readiness(p) === "unverified") ??
    null;
}

export function providerKnownUsable(
  provider: AgentChatProviderKind,
  off: ReadonlySet<AgentChatProviderKind> = disabledProviders(),
): boolean {
  const readiness = cachedNewChatReadiness(off)(provider);
  return readiness === "ready" || readiness === "unverified";
}

function cachedNewChatReadiness(off: ReadonlySet<AgentChatProviderKind>) {
  const slots = useProviderHealth.getState().slots;
  const { accounts, defaults } = useProviderAccounts.getState();
  return (provider: AgentChatProviderKind): ProviderReadiness | null => {
    const slot = slots[provider];
    if (off.has(provider) || slot.lastProbeFailed || !slot.report) return null;
    return newChatReadiness(provider, slot.report, accounts, defaults);
  };
}

export const NEW_CHAT_SETTING_KEYS = {
  provider: "chat.default_provider",
  model: "chat.default_model",
  effort: "chat.default_effort",
} as const;

export interface NewChatModelDefaults {
  provider: AgentChatProviderKind;
  model: string | null;
  effort: string | null;
}

export function resolveNewChatModelDefaults(): NewChatModelDefaults {
  const settings = useSettingsStore.getState().settings;
  const provider = savedNewChatProvider();
  const off = disabledProviders();
  if (!provider) {
    if (useChatGptStore.getState().status?.phase === "connected" && !off.has("codex")) {
      return {
        provider: "codex",
        model: useProviderCapabilities.getState().codex?.models[0]?.id ?? null,
        effort: null,
      };
    }
    const fallback = firstUsableProvider(off) ?? (off.has(AUTOMATIC_NEW_CHAT_PROVIDER)
      ? NEW_CHAT_DEFAULT_PROVIDERS.find((p) => !off.has(p)) ?? AUTOMATIC_NEW_CHAT_PROVIDER
      : AUTOMATIC_NEW_CHAT_PROVIDER);
    return {
      provider: fallback,
      model: automaticModelId(fallback),
      effort: null,
    };
  }

  const savedModel = settings[NEW_CHAT_SETTING_KEYS.model] || null;
  const savedEffort = settings[NEW_CHAT_SETTING_KEYS.effort] || null;
  const caps = selectCapabilities(useProviderCapabilities.getState(), provider);
  const connectedPlan = provider === "codex" &&
    useChatGptStore.getState().status?.phase === "connected";
  if (!caps) {
    return {
      provider,
      model: savedModel ?? (connectedPlan ? null : defaultModelId(provider)),
      effort: savedEffort,
    };
  }

  const model = selectModel(caps, savedModel);
  if (!model) {
    return { provider, model: connectedPlan ? null : defaultModelId(provider), effort: null };
  }
  return {
    provider,
    model: model.id,
    effort:
      savedEffort && model.effort_levels.includes(savedEffort)
        ? savedEffort
        : null,
  };
}

/** The model an automatically picked provider starts on: the head of its
 *  harvested catalog, else the provider's own "default" alias where it has
 *  one, else null, which starts the session on the agent's own default.
 *  Never a hardcoded concrete id: that model may need credentials the user
 *  doesn't have (OpenCode routes `anthropic/…` through Anthropic). The
 *  draft re-resolves to the catalog once it is harvested
 *  (`reseedBootstrapDrafts`). */
function automaticModelId(provider: AgentChatProviderKind): string | null {
  const harvested = selectCapabilities(useProviderCapabilities.getState(), provider)?.models[0]?.id;
  if (harvested) return harvested;
  const fallback = defaultModelId(provider);
  return fallback === "default" ? fallback : null;
}

function savedNewChatProvider(): AgentChatProviderKind | null {
  const provider = useSettingsStore.getState().settings[NEW_CHAT_SETTING_KEYS.provider] as
    | AgentChatProviderKind
    | undefined;
  if (!provider || !NEW_CHAT_DEFAULT_PROVIDERS.includes(provider)) return null;
  return disabledProviders().has(provider) ? null : provider;
}

export function isAutomaticNewChatProvider(): boolean {
  return savedNewChatProvider() === null;
}
