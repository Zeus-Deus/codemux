import { create } from "zustand";
import type { PluginInstallation, PluginSettingValue } from "./contract";
import { buildPluginSettingsPatch, pluginSettingsDraft, type PluginSettingDraft } from "./model";

export interface PluginSettingsDraftEntry {
  readonly digest: string;
  readonly base: Readonly<Record<string, PluginSettingValue>>;
  readonly draft: PluginSettingDraft;
  readonly clearedSecrets: ReadonlySet<string>;
}

export const usePluginSettingsDrafts = create<{
  readonly drafts: Readonly<Record<string, PluginSettingsDraftEntry>>;
  readonly saving: Readonly<Record<string, true>>;
}>(() => ({ drafts: {}, saving: {} }));

const entryFor = (
  drafts: Readonly<Record<string, PluginSettingsDraftEntry>>,
  installation: PluginInstallation,
): PluginSettingsDraftEntry | null => {
  const entry = drafts[installation.installationId];
  return entry !== undefined && entry.digest === installation.digest ? entry : null;
};

export function usePluginSettingsDraft(installation: PluginInstallation): PluginSettingsDraftEntry | null {
  return usePluginSettingsDrafts((state) => entryFor(state.drafts, installation));
}

export function pluginSettingsView(installation: PluginInstallation, entry: PluginSettingsDraftEntry | null) {
  return entry ?? {
    digest: installation.digest,
    base: installation.settings,
    draft: pluginSettingsDraft(installation),
    clearedSecrets: new Set<string>(),
  };
}

export function editPluginSettings(
  installation: PluginInstallation,
  next: Pick<PluginSettingsDraftEntry, "draft" | "clearedSecrets">,
): void {
  const current = entryFor(usePluginSettingsDrafts.getState().drafts, installation);
  const base = current?.base ?? installation.settings;
  const patch = buildPluginSettingsPatch(installation.manifest.settings, base, next.draft, next.clearedSecrets);
  const clean = patch.ok && Object.keys(patch.values).length === 0;
  setDraft(
    installation.installationId,
    clean ? null : { digest: installation.digest, base, draft: next.draft, clearedSecrets: next.clearedSecrets },
  );
}

export function usePluginSettingsSaving(installationId: string): boolean {
  return usePluginSettingsDrafts((state) => state.saving[installationId] === true);
}

export function setPluginSettingsSaving(installationId: string, saving: boolean): void {
  usePluginSettingsDrafts.setState((state) => {
    if (saving === (state.saving[installationId] === true)) return state;
    const next = { ...state.saving };
    if (saving) next[installationId] = true;
    else delete next[installationId];
    return { saving: next };
  });
}

export function discardPluginSettings(installationId: string, submitted?: PluginSettingsDraftEntry | null): void {
  if (submitted !== undefined && usePluginSettingsDrafts.getState().drafts[installationId] !== submitted) return;
  setDraft(installationId, null);
}

export function prunePluginSettingsDrafts(installations: ReadonlyArray<PluginInstallation>): void {
  const { drafts } = usePluginSettingsDrafts.getState();
  const live = new Map(installations.map((installation) => [installation.installationId, installation.digest]));
  const stale = Object.entries(drafts).filter(([installationId, entry]) => live.get(installationId) !== entry.digest);
  if (stale.length === 0) return;
  const next = { ...drafts };
  for (const [installationId] of stale) delete next[installationId];
  usePluginSettingsDrafts.setState({ drafts: next });
}

function setDraft(installationId: string, entry: PluginSettingsDraftEntry | null): void {
  usePluginSettingsDrafts.setState(({ drafts }) => {
    if (entry !== null) return { drafts: { ...drafts, [installationId]: entry } };
    if (!(installationId in drafts)) return { drafts };
    const next = { ...drafts };
    delete next[installationId];
    return { drafts: next };
  });
}
