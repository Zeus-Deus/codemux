import type { PluginInstallation } from "./contract";
import {
  pluginAttention,
  pluginReviewSubject,
  pluginSourceLabel,
  type PluginReviewRevision,
  type PluginStatusPresentation,
} from "./model";

const STAGED_LABELS: Record<Exclude<PluginReviewRevision, "install">, (version: string) => string> = {
  update: (version) => `Update ${version} ready`,
  "local-repair": () => "Local fix ready",
  previous: (version) => `Previous v${version} ready`,
};

export function pluginStagedLabel(installation: PluginInstallation): string | null {
  const pending = installation.pendingUpdate;
  if (pending === undefined) return null;
  const revision = pluginReviewSubject(installation).revision;
  return revision === "install" ? null : STAGED_LABELS[revision](pending.manifest.version);
}

export function pluginNeedsAttention(installation: PluginInstallation, status: PluginStatusPresentation): boolean {
  if (status.primary !== "none" || installation.pendingUpdate !== undefined) return true;
  return pluginAttention(installation)?.notify === true;
}

export function pluginMatchesQuery(installation: PluginInstallation, needle: string): boolean {
  if (needle === "") return true;
  const { name, id, description } = installation.manifest;
  return [name, id, description ?? "", pluginSourceLabel(installation.source)].join("\n").toLowerCase().includes(needle);
}

export function sortPluginInstallations(
  installations: ReadonlyArray<PluginInstallation>,
): ReadonlyArray<PluginInstallation> {
  return [...installations].sort(
    (left, right) =>
      left.manifest.name.localeCompare(right.manifest.name, undefined, { sensitivity: "base" }) ||
      (left.installationId < right.installationId ? -1 : left.installationId > right.installationId ? 1 : 0),
  );
}

export function pluginDuplicateHints(installations: ReadonlyArray<PluginInstallation>): ReadonlyMap<string, string> {
  const byName = new Map<string, PluginInstallation[]>();
  for (const installation of installations) {
    const key = installation.manifest.name.trim().toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), installation]);
  }
  const hints = new Map<string, string>();
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    for (const installation of group) {
      const sharedId = group.some(
        (other) => other !== installation && other.manifest.id === installation.manifest.id,
      );
      hints.set(installation.installationId, sharedId ? pluginSourceLabel(installation.source) : installation.manifest.id);
    }
  }
  return hints;
}

export function pluginRowSummary(
  installation: PluginInstallation,
  status: PluginStatusPresentation,
  options: { readonly unsavedSettings?: boolean } = {},
): string {
  const attention = pluginAttention(installation);
  return [
    status.label,
    pluginStagedLabel(installation),
    attention && attention.kind !== "read-only" && attention.notify ? attention.title : null,
    options.unsavedSettings ? "Unsaved settings" : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
