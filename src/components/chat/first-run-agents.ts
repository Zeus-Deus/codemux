import { useEffect, useMemo, useRef } from "react";
import { create } from "zustand";
import {
  AUTOMATIC_PROVIDER_ORDER,
  newChatReadiness,
} from "@/lib/agent-chat/new-chat-defaults";
import { useDisabledProviders } from "@/lib/agent-chat/provider-enablement";
import { useAppStore } from "@/stores/app-store";
import { useUIStore } from "@/stores/ui-store";
import { dbGetRecentProjects } from "@/tauri/commands";
import { useCustomAcp } from "@/stores/custom-acp-store";
import { useHermes } from "@/stores/hermes-store";
import { defaultAccountSignedIn, useProviderAccounts } from "@/stores/provider-accounts-store";
import {
  useProbedProviderHealth,
  useProviderHealth,
  type ProviderReadiness,
} from "@/stores/provider-health-store";
import type {
  AgentChatProviderKind,
  AppStateSnapshot,
  ProviderHealthReport,
} from "@/tauri/types";

export const AGENT_NAME: Record<AgentChatProviderKind, string> = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  grok: "Grok",
  antigravity: "Antigravity",
  hermes: "Hermes",
  acp: "Custom agent",
  opencode: "OpenCode",
};

const REPROBE_MIN_MS = 10_000;

const RELIST_MIN_MS = 30_000;

type ExtraList = "hermes" | "acp";

interface ListFailure {
  at: number;
  absent: boolean;
}

interface FirstRunSession {
  pastProjectsChecked: boolean;
  listFailed: Partial<Record<ExtraList, ListFailure>>;
  accountsFailed: boolean;
  accountsProbedAt: number;
  connectDismissed: boolean;
}

export const useFirstRunSession = create<FirstRunSession>(() => ({
  pastProjectsChecked: false,
  listFailed: {},
  accountsFailed: false,
  accountsProbedAt: 0,
  connectDismissed: false,
}));

function isSetupRequired(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith("setup_required:");
}

const isHome = (w: { workspace_type?: string }) => w.workspace_type === "home";

export const PAST_PROJECTS_RETRY_MS = [2_000, 4_000, 8_000] as const;

let pastProjectsBusy = false;
let pastProjectsFailures = 0;

function settlePastProjects() {
  pastProjectsBusy = false;
  pastProjectsFailures = 0;
  useFirstRunSession.setState({ pastProjectsChecked: true });
}

function checkPastProjects() {
  pastProjectsBusy = true;
  Promise.resolve()
    .then(() => dbGetRecentProjects(10))
    .then((rows) => {
      const workspaces = useAppStore.getState().appState?.workspaces ?? [];
      const homePaths = new Set(
        [useAppStore.getState().homeDir, ...workspaces.map((w) => w.cwd)].filter(Boolean),
      );
      if ((rows ?? []).some((row) => !homePaths.has(row.path))) {
        useUIStore.setState({ firstRunDone: true });
      }
      settlePastProjects();
    })
    .catch(() => {
      const delay = PAST_PROJECTS_RETRY_MS[pastProjectsFailures++];
      if (delay === undefined || useUIStore.getState().firstRunDone) settlePastProjects();
      else setTimeout(checkPastProjects, delay);
    });
}

function trackFirstRun(appState: AppStateSnapshot | null) {
  if (!appState || useUIStore.getState().firstRunDone) return;
  const workspaces = appState.workspaces ?? [];
  if (workspaces.some((w) => !isHome(w))) {
    useUIStore.setState({ firstRunDone: true });
    return;
  }
  if (pastProjectsBusy || useFirstRunSession.getState().pastProjectsChecked) return;
  checkPastProjects();
}
trackFirstRun(useAppStore.getState().appState);
useAppStore.subscribe((s) => trackFirstRun(s.appState));

function useOnlyHomeOpen(): boolean {
  return useAppStore((s) => !!s.appState && (s.appState.workspaces ?? []).every(isHome));
}

export function useFirstRun(): boolean {
  const onlyHome = useOnlyHomeOpen();
  const done = useUIStore((s) => s.firstRunDone);
  const checked = useFirstRunSession((s) => s.pastProjectsChecked);
  return onlyHome && !done && checked;
}

export function useShowProjectActions(): boolean {
  return useOnlyHomeOpen();
}

export interface FirstRunAgents {
  providers: readonly AgentChatProviderKind[];
  reports: Partial<Record<AgentChatProviderKind, ProviderHealthReport>>;
  known: boolean;
  ready: AgentChatProviderKind[];
  unverified: AgentChatProviderKind[];
  needsAgent: boolean;
}

export function useFirstRunAgents(active: boolean): FirstRunAgents {
  const disabled = useDisabledProviders();
  const providers = useMemo(
    () => AUTOMATIC_PROVIDER_ORDER.filter((p) => !disabled.has(p)),
    [disabled],
  );
  const health = useProbedProviderHealth(providers, active);
  const settledOnce = useRef(false);
  if (providers.every((p) => health[p]?.pending === false)) settledOnce.current = true;
  const settled = settledOnce.current;

  const hermesOn = !disabled.has("hermes");
  const acpOn = !disabled.has("acp");
  useEffect(() => {
    if (!active) return;
    const list = (kind: ExtraList, load: () => Promise<unknown>) => {
      const failed = useFirstRunSession.getState().listFailed[kind];
      if (failed && Date.now() - failed.at < RELIST_MIN_MS) return;
      load().then(
        () =>
          useFirstRunSession.setState((s) => {
            const { [kind]: _cleared, ...listFailed } = s.listFailed;
            return { listFailed };
          }),
        (error: unknown) =>
          useFirstRunSession.setState((s) => ({
            listFailed: {
              ...s.listFailed,
              [kind]: { at: Date.now(), absent: isSetupRequired(error) },
            },
          })),
      );
    };
    if (hermesOn && !useHermes.getState().profiles) list("hermes", () => useHermes.getState().loadProfiles());
    if (acpOn && !useCustomAcp.getState().agents) list("acp", () => useCustomAcp.getState().loadAgents());
    if (!useProviderAccounts.getState().accounts) {
      useProviderAccounts.getState().load().then(
        () => useFirstRunSession.setState({ accountsFailed: false }),
        () => useFirstRunSession.setState({ accountsFailed: true }),
      );
    }
  }, [active, hermesOn, acpOn]);
  const accounts = useProviderAccounts((s) => s.accounts);
  const accountDefaults = useProviderAccounts((s) => s.defaults);
  const accountsFailed = useFirstRunSession((s) => s.accountsFailed);
  const connectDismissed = useFirstRunSession((s) => s.connectDismissed);
  const hermesAbsent = useFirstRunSession((s) => !!s.listFailed.hermes?.absent);
  const hermesKnown = useHermes((s) => !hermesOn || s.profiles !== null) || hermesAbsent;
  const acpKnown = useCustomAcp((s) => !acpOn || s.agents !== null);
  const extrasListed = hermesKnown && acpKnown;
  const hasHermesProfile = useHermes((s) => hermesOn && (s.profiles?.length ?? 0) > 0);
  const hasCustomAgent = useCustomAcp((s) => acpOn && !!s.agents?.some((a) => a.enabled));
  const hasExtraAgent = hasHermesProfile || hasCustomAgent;

  return useMemo(() => {
    const reports: FirstRunAgents["reports"] = {};
    for (const provider of providers) {
      const report = health[provider]?.report;
      if (report) reports[provider] = report;
    }
    const accountsPending = !accounts && !accountsFailed && providers.some(
      (p) => (p === "claude" || p === "codex") && reports[p]?.installed,
    );
    const withReadiness = (readiness: ProviderReadiness) =>
      providers.filter((p) =>
        reports[p] && newChatReadiness(p, reports[p], accounts, accountDefaults) === readiness,
      );
    const ready = withReadiness("ready");
    const unverified = withReadiness("unverified");
    const needsAgent =
      !connectDismissed &&
      providers.length > 0 &&
      providers.every((p) => reports[p]) &&
      !accountsPending &&
      ready.length === 0 &&
      unverified.length === 0 &&
      extrasListed &&
      !hasExtraAgent;
    const known = settled && !accountsPending;
    return { providers, reports, known, ready, unverified, needsAgent };
  }, [
    providers, health, settled, connectDismissed, extrasListed, hasExtraAgent,
    accounts, accountDefaults, accountsFailed,
  ]);
}

export function dismissConnectAgent(): void {
  useFirstRunSession.setState({ connectDismissed: true });
}

export function useReprobeOnReturn(
  providers: readonly AgentChatProviderKind[],
  active: boolean,
): void {
  const activeOnMount = useRef(active);
  useEffect(() => {
    if (!active) return;
    const reprobe = (minAgeMs: number) => {
      const { slots, refresh } = useProviderHealth.getState();
      for (const provider of providers) {
        const slot = slots[provider];
        if (slot.inFlight || slot.queuedForce) continue;
        if (Date.now() - Math.max(slot.fetchedAt, slot.lastAttemptAt) < minAgeMs) continue;
        void refresh(provider, { force: true });
      }
      const accounts = useProviderAccounts.getState();
      const hasExtraDefault = providers.some((provider) =>
        accounts.accounts && defaultAccountSignedIn(accounts.accounts, accounts.defaults, provider) !== undefined,
      );
      if (hasExtraDefault && Date.now() - useFirstRunSession.getState().accountsProbedAt >= minAgeMs) {
        useFirstRunSession.setState({ accountsProbedAt: Date.now() });
        void accounts.refresh().then(
          () => useFirstRunSession.setState({ accountsFailed: false }),
          () => useFirstRunSession.setState({ accountsFailed: true }),
        );
      }
    };
    reprobe(activeOnMount.current ? 0 : REPROBE_MIN_MS);
    activeOnMount.current = false;
    const onFocus = () => reprobe(REPROBE_MIN_MS);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [providers, active]);
}
