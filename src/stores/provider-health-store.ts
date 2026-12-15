import { useEffect, useMemo } from "react";
import { create } from "zustand";

import { agentChatProviderHealth } from "@/tauri/commands";
import type { AgentChatProviderKind, ProviderHealthReport } from "@/tauri/types";

const HEALTH_TTL_MS = 5 * 60 * 1000;

export const HEALTH_REPROBE_MS = HEALTH_TTL_MS;

const FOCUS_REPROBE_MIN_MS = 10_000;

export function healthBlocksSend(report: ProviderHealthReport | null): boolean {
  if (!report || report.status !== "error") return false;
  return !report.installed || !!report.login_command;
}

interface ProviderHealthSlot {
  report: ProviderHealthReport | null;
  fetchedAt: number;
  lastProbeFailed: boolean;
  lastAttemptAt: number;
  inFlight: Promise<ProviderHealthReport | null> | null;
  queuedForce: Promise<ProviderHealthReport | null> | null;
  dismissedKey: string | null;
}

type SlotMap = Record<AgentChatProviderKind, ProviderHealthSlot>;

interface ProviderHealthStore {
  slots: SlotMap;
  refresh: (
    provider: AgentChatProviderKind,
    opts?: { force?: boolean },
  ) => Promise<ProviderHealthReport | null>;
  noteProviderSuccess: (provider: AgentChatProviderKind) => Promise<void>;
  reprobeUnhealthy: (provider: AgentChatProviderKind) => Promise<void>;
  ensureReady: (
    provider: AgentChatProviderKind,
  ) => Promise<ProviderHealthReport | null>;
  dismiss: (provider: AgentChatProviderKind) => void;
}

export function emptyHealthSlot(): ProviderHealthSlot {
  return {
    report: null,
    fetchedAt: 0,
    lastProbeFailed: false,
    lastAttemptAt: 0,
    inFlight: null,
    queuedForce: null,
    dismissedKey: null,
  };
}

export function healthBannerKey(report: ProviderHealthReport): string {
  return `${report.status}\0${report.message ?? ""}`;
}

export const useProviderHealth = create<ProviderHealthStore>((set, get) => ({
  slots: {
    claude: emptyHealthSlot(),
    codex: emptyHealthSlot(),
    cursor: emptyHealthSlot(),
    grok: emptyHealthSlot(),
    antigravity: emptyHealthSlot(),
    hermes: emptyHealthSlot(),
    acp: emptyHealthSlot(),
    opencode: emptyHealthSlot(),
  },
  refresh: async (provider, opts) => {
    if (provider === "acp") return null;
    const slot = get().slots[provider];
    if (slot.inFlight) {
      if (!opts?.force) return slot.inFlight;
      if (slot.queuedForce) return slot.queuedForce;
      const queued = slot.inFlight
        .catch(() => {})
        .then(() => {
          set((state) => ({
            slots: {
              ...state.slots,
              [provider]: { ...state.slots[provider], queuedForce: null },
            },
          }));
          return get().refresh(provider, { force: true });
        });
      set((state) => ({
        slots: {
          ...state.slots,
          [provider]: { ...state.slots[provider], queuedForce: queued },
        },
      }));
      return queued;
    }
    const checkedAt = slot.lastProbeFailed ? slot.lastAttemptAt : slot.fetchedAt;
    const fresh = Date.now() - checkedAt < HEALTH_TTL_MS;
    if (fresh && !opts?.force) return slot.lastProbeFailed ? null : slot.report;
    const probe = agentChatProviderHealth(provider)
      .then((report) => {
        set((state) => {
          const prev = state.slots[provider];
          const dismissedKey =
            report.status === "ready" ? null : prev.dismissedKey;
          return {
            slots: {
              ...state.slots,
              [provider]: {
                ...prev,
                report,
                fetchedAt: Date.now(),
                lastProbeFailed: false,
                lastAttemptAt: Date.now(),
                inFlight: null,
                dismissedKey,
              },
            },
          };
        });
        return report;
      })
      .catch((err) => {
        console.warn(`[provider-health] probe(${provider}) failed:`, err);
        set((state) => ({
          slots: {
            ...state.slots,
            [provider]: {
              ...state.slots[provider],
              lastProbeFailed: true,
              lastAttemptAt: Date.now(),
              inFlight: null,
            },
          },
        }));
        return null;
      });
    set((state) => ({
      slots: {
        ...state.slots,
        [provider]: { ...state.slots[provider], inFlight: probe },
      },
    }));
    return probe;
  },
  noteProviderSuccess: async (provider) => {
    const slot = get().slots[provider];
    if (!slot.report || slot.report.status === "ready") return;
    set((state) => ({
      slots: {
        ...state.slots,
        [provider]: {
          ...state.slots[provider],
          report: null,
          fetchedAt: 0,
        },
      },
    }));
    await get().refresh(provider, { force: true });
  },
  reprobeUnhealthy: async (provider) => {
    const slot = get().slots[provider];
    if (!slot.report || slot.report.status === "ready") return;
    if (slot.inFlight) {
      await slot.inFlight;
      return;
    }
    await get().refresh(provider, { force: true });
  },
  ensureReady: async (provider) => {
    const cached = get().slots[provider].report;
    const report = await get().refresh(provider, { force: healthBlocksSend(cached) });
    if (!report || !healthBlocksSend(report)) return null;
    set((state) => ({
      slots: {
        ...state.slots,
        [provider]: { ...state.slots[provider], dismissedKey: null },
      },
    }));
    return report;
  },
  dismiss: (provider) => {
    set((state) => {
      const slot = state.slots[provider];
      if (!slot.report || slot.report.status === "ready") return state;
      return {
        slots: {
          ...state.slots,
          [provider]: { ...slot, dismissedKey: healthBannerKey(slot.report) },
        },
      };
    });
  },
}));

export function selectVisibleHealthReport(
  state: ProviderHealthStore,
  provider: AgentChatProviderKind,
): ProviderHealthReport | null {
  const slot = state.slots[provider];
  if (!slot.report || slot.report.status === "ready") return null;
  if (slot.dismissedKey === healthBannerKey(slot.report)) return null;
  return slot.report;
}

export type ProviderReadiness = "ready" | "unverified" | "not_ready" | "not_installed";

export function providerReadiness(report: ProviderHealthReport): ProviderReadiness {
  if (report.status === "ready") return "ready";
  if (!report.installed) return "not_installed";
  return report.status === "warning" ? "unverified" : "not_ready";
}

export interface ProbedProviderHealth {
  report: ProviderHealthReport | null;
  pending: boolean;
}

export function useProbedProviderHealth(
  providers: readonly AgentChatProviderKind[],
  active: boolean,
): Partial<Record<AgentChatProviderKind, ProbedProviderHealth>> {
  const refresh = useProviderHealth((s) => s.refresh);
  const slots = useProviderHealth((s) => s.slots);
  useEffect(() => {
    if (!active) return;
    for (const provider of providers) void refresh(provider);
  }, [active, providers, refresh, slots]);
  return useMemo(
    () =>
      Object.fromEntries(
        providers.map((provider) => {
          const slot = slots[provider];
          const checkedAt = slot.lastProbeFailed ? slot.lastAttemptAt : slot.fetchedAt;
          const pending =
            slot.inFlight !== null ||
            slot.queuedForce !== null ||
            checkedAt === 0 ||
            Date.now() - checkedAt >= HEALTH_TTL_MS;
          return [provider, { report: slot.lastProbeFailed ? null : slot.report, pending }];
        }),
      ),
    [active, providers, slots],
  );
}

export function useProviderHealthRecoveryPoll(
  provider: AgentChatProviderKind | null | undefined,
): void {
  const reprobeUnhealthy = useProviderHealth((s) => s.reprobeUnhealthy);
  useEffect(() => {
    if (!provider) return;
    const timer = setInterval(() => {
      void reprobeUnhealthy(provider);
    }, HEALTH_REPROBE_MS);
    const onFocus = () => {
      const { fetchedAt, lastAttemptAt } = useProviderHealth.getState().slots[provider];
      if (Date.now() - Math.max(fetchedAt, lastAttemptAt) < FOCUS_REPROBE_MIN_MS) return;
      void reprobeUnhealthy(provider);
    };
    onFocus();
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [provider, reprobeUnhealthy]);
}
