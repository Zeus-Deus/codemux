import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type {
  PluginCardReference,
  PluginCatalogue,
  PluginChanged,
  PluginEventBacklog,
  PluginEventBacklogPolicy,
  PluginGrants,
  PluginInstallation,
  PluginInvokeInput,
  PluginInvokeResult,
  PluginRepairWorkspace,
  PluginSettingValue,
  PluginSource,
  PluginTreeSnapshot,
} from "./contract";
import { pluginFailure } from "./model";
import { readPluginCatalogue, readPluginInstallation, readPluginInvokeResult } from "./wire";

export const PLATFORM_REQUEST_COMMAND = "plugins_platform_request";
export const PLATFORM_CHANGED_EVENT = "plugins_platform_changed";
export const PLATFORM_CATALOGUE_CHANGED_EVENT = "plugins_platform_catalogue_changed";

export async function platformRequest<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  try {
    return await invoke<T>(PLATFORM_REQUEST_COMMAND, { method, params });
  } catch (error) {
    throw pluginFailure(error);
  }
}

interface PlatformPluginsState {
  catalogue: PluginCatalogue | null;
  loaded: boolean;
  error: string | null;
  revisions: ReadonlyMap<string, number>;
}

export const usePlatformPluginsStore = create<PlatformPluginsState>()(() => ({
  catalogue: null,
  loaded: false,
  error: null,
  revisions: new Map(),
}));

let started = false;
let reading: Promise<void> | null = null;
let again = false;
let lastCatalogueJson: string | null = null;

export const pluginChangeKey = (change: Pick<PluginChanged, "installationId" | "generation" | "topic">) =>
  `${change.installationId}\0${change.generation}\0${change.topic}`;

export const pluginTreeTopic = (treeId: string) => `tree:${treeId}`;
export const pluginViewTopic = (viewId: string) => `view:${viewId}`;
export const pluginStatusTopic = (statusId: string) => `status:${statusId}`;

export function refreshPlatformCatalogue(): Promise<void> {
  if (reading) {
    again = true;
    return reading;
  }
  reading = (async () => {
    do {
      again = false;
      try {
        const raw = await platformRequest<unknown>("catalogue");
        const catalogue = readPluginCatalogue(raw);
        if (catalogue === null) {
          throw { reason: "invalid_result", message: "Plugins are unavailable in this version of Codemux." };
        }
        const json = JSON.stringify(catalogue);
        const state = usePlatformPluginsStore.getState();
        if (json === lastCatalogueJson && state.catalogue !== null && state.loaded && state.error === null) continue;
        lastCatalogueJson = json;
        usePlatformPluginsStore.setState({
          catalogue,
          loaded: true,
          error: null,
        });
      } catch (error) {
        usePlatformPluginsStore.setState({ loaded: true, error: pluginFailure(error).message });
      }
    } while (again);
  })().finally(() => {
    reading = null;
  });
  return reading;
}

export function ensurePlatformPlugins(): void {
  if (started) return;
  started = true;
  void refreshPlatformCatalogue();
  void listen(PLATFORM_CATALOGUE_CHANGED_EVENT, () => void refreshPlatformCatalogue()).catch(() => {});
  void listen<PluginChanged>(PLATFORM_CHANGED_EVENT, (event) => {
    const change = event.payload;
    if (!change || typeof change.topic !== "string") return;
    usePlatformPluginsStore.setState((state) => {
      const key = pluginChangeKey(change);
      return { revisions: new Map(state.revisions).set(key, (state.revisions.get(key) ?? 0) + 1) };
    });
  }).catch(() => {});
}

function upsert(raw: unknown): PluginInstallation {
  const installation = readPluginInstallation(raw);
  if (installation === null) {
    void refreshPlatformCatalogue();
    throw { reason: "invalid_result", message: "The plugin host returned an unreadable record." };
  }
  lastCatalogueJson = null;
  usePlatformPluginsStore.setState((state) => {
    if (state.catalogue === null) return state;
    const installations = state.catalogue.installations.some((entry) => entry.installationId === installation.installationId)
      ? state.catalogue.installations.map((entry) =>
          entry.installationId === installation.installationId ? installation : entry,
        )
      : [...state.catalogue.installations, installation];
    return { catalogue: { ...state.catalogue, installations } };
  });
  void refreshPlatformCatalogue();
  return installation;
}

export function usePlatformCatalogue(): Pick<PlatformPluginsState, "catalogue" | "loaded" | "error"> {
  useEffect(ensurePlatformPlugins, []);
  return usePlatformPluginsStore(
    useShallow((state) => ({ catalogue: state.catalogue, loaded: state.loaded, error: state.error })),
  );
}

export function usePlatformChangeRevision(
  change: Pick<PluginChanged, "installationId" | "generation" | "topic"> | null,
): number | undefined {
  const key = change === null ? null : pluginChangeKey(change);
  return usePlatformPluginsStore((state) => (key === null ? undefined : state.revisions.get(key)));
}

export const PLATFORM_CONTRIBUTION_SOURCE = "platform";

export function platformPluginLabel(contributionOwner: string): string {
  const installationId = contributionOwner.startsWith("@") ? contributionOwner.slice(1) : contributionOwner;
  const installation = usePlatformPluginsStore
    .getState()
    .catalogue?.installations.find((entry) => entry.installationId === installationId);
  return installation?.manifest.name ?? "Plugin";
}

export const readPlatformCatalogue = () => usePlatformPluginsStore.getState().catalogue;

export const platformInvoke = async (input: PluginInvokeInput): Promise<PluginInvokeResult> =>
  readPluginInvokeResult(await platformRequest<unknown>("invoke", { ...input }));

async function viewDocument(method: string, params: Record<string, unknown>): Promise<{ html: string }> {
  const result = await platformRequest<unknown>(method, params);
  const html = typeof result === "object" && result !== null ? (result as { html?: unknown }).html : undefined;
  if (typeof html !== "string") throw { reason: "invalid_result", message: "The plugin host returned no view." };
  return { html };
}

export const platformReadView = (input: { installationId: string; generation: string; viewId: string }) =>
  viewDocument("readView", input);

export const platformReadCardView = (input: { installationId: string; generation: string; card: PluginCardReference }) =>
  viewDocument("readCardView", input);

export const platformReadTree = (input: { installationId: string; generation: string; treeId: string; operationId: string }) =>
  platformRequest<PluginTreeSnapshot>("readTree", input);

export const platformInstall = async (source: PluginSource) =>
  upsert(await platformRequest<unknown>("install", { source }));

export const platformConsent = async (input: {
  installationId: string;
  digest: string;
  grants: PluginGrants;
  eventBacklog?: PluginEventBacklogPolicy;
}) => upsert(await platformRequest<unknown>("consent", input));

export const platformSetEnabled = async (input: {
  installationId: string;
  enabled: boolean;
  eventBacklog?: PluginEventBacklogPolicy;
}) => upsert(await platformRequest<unknown>("setEnabled", input));

export const platformResume = async (input: { installationId: string; eventBacklog?: PluginEventBacklogPolicy }) =>
  upsert(await platformRequest<unknown>("resume", input));

export const platformRefresh = async (installationId: string) =>
  upsert(await platformRequest<unknown>("refresh", { installationId }));

export const platformDiscardPendingUpdate = async (installationId: string) =>
  upsert(await platformRequest<unknown>("discardPendingUpdate", { installationId }));

export const platformUpdateSettings = async (installationId: string, values: Record<string, PluginSettingValue>) =>
  upsert(await platformRequest<unknown>("updateSettings", { installationId, values }));

export async function platformRemove(installationId: string, deleteData: boolean): Promise<void> {
  await platformRequest<unknown>("remove", { installationId, ...(deleteData ? { deleteData: true } : {}) });
  usePlatformPluginsStore.setState((state) =>
    state.catalogue === null
      ? state
      : {
          catalogue: {
            ...state.catalogue,
            installations: state.catalogue.installations.filter((entry) => entry.installationId !== installationId),
          },
        },
  );
  void refreshPlatformCatalogue();
}

export async function platformBacklog(installationId: string): Promise<PluginEventBacklog> {
  const raw = await platformRequest<unknown>("backlog", { installationId });
  const value = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const count = (key: string) =>
    typeof value[key] === "number" && Number.isSafeInteger(value[key]) && (value[key] as number) >= 0
      ? (value[key] as number)
      : null;
  const [total, after, through] = [count("count"), count("afterSequence"), count("throughSequence")];
  if (total === null || after === null || through === null || typeof value.requiresChoice !== "boolean") {
    throw { reason: "invalid_result", message: "The plugin host returned an unreadable missed-runs answer." };
  }
  return { count: total, afterSequence: after, throughSequence: through, requiresChoice: value.requiresChoice };
}

export const platformPrepareRepair = async (installationId: string): Promise<PluginRepairWorkspace> => {
  const raw = await platformRequest<unknown>("prepareRepair", { installationId });
  void refreshPlatformCatalogue();
  const value = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const fields = ["workspaceId", "directory", "baseDigest", "baseGeneration", "draft"] as const;
  if (!fields.every((field) => typeof value[field] === "string")) {
    throw { reason: "invalid_result", message: "The plugin host returned no repair folder." };
  }
  return Object.fromEntries(fields.map((field) => [field, value[field]])) as unknown as PluginRepairWorkspace;
};

export const platformStageRepair = async (input: { installationId: string; workspaceId: string; baseDigest: string }) =>
  upsert(await platformRequest<unknown>("stageRepair", input));

export const platformStagePrevious = async (input: { installationId: string; expectedDigest: string }) =>
  upsert(
    await platformRequest<unknown>("stagePrevious", { ...input, acknowledgeCurrentData: true }),
  );

const subscribeVisibility = (listener: () => void) => {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
};
const documentVisible = () => document.visibilityState !== "hidden";

export const useDocumentVisible = () => useSyncExternalStore(subscribeVisibility, documentVisible, () => true);

export function resetPlatformPluginsForTests(state: Partial<PlatformPluginsState> = {}): void {
  started = true;
  reading = null;
  again = false;
  lastCatalogueJson = null;
  usePlatformPluginsStore.setState({ catalogue: null, loaded: false, error: null, revisions: new Map(), ...state });
}
