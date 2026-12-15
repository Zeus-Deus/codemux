import { useMemo } from "react";

import { useAppStore } from "@/stores/app-store";
import { useHosts } from "@/stores/hosts-store";
import { useHostStatuses } from "@/stores/host-status-store";
import { useWorkspacesSync } from "@/stores/workspaces-sync-store";
import { useCoarseClock } from "@/lib/use-coarse-clock";
import { relativeTime } from "@/components/settings/remote-access-utils";
import { isUpdating } from "@/lib/devices-attention";
import {
  detectDivergedRows,
  type DivergenceInfo,
} from "@/lib/workspace-divergence";
import type {
  HostStatusView,
  HostView,
  WorkspaceSyncView,
} from "@/tauri/commands";

export type DeviceTone = "online" | "updating" | "attention" | "offline" | "checking";

export interface DeviceRow {
  sync: WorkspaceSyncView;
  divergedLabel: string | null;
}

export interface DeviceProject {
  key: string;
  name: string;
  projectUid: string | null;
  rows: DeviceRow[];
}

export interface DeviceCard {
  key: string;
  host: HostView | null;
  name: string;
  serverId: string | null;
  tone: DeviceTone;
  statusLabel: string;
  statusDetail: string | null;
  remoteControlServing: boolean;
  diskBytes: number | null;
  projects: DeviceProject[];
}

export function cardRowCount(card: DeviceCard): number {
  return card.projects.reduce((n, p) => n + p.rows.length, 0);
}

export function remoteProjectName(row: WorkspaceSyncView): string | null {
  const fromPath = row.project_path
    ? row.project_path.split("/").filter(Boolean).slice(-1)[0] ?? null
    : null;
  return fromPath ?? (row.title.trim() || null);
}

export function groupRowsByProject(rows: readonly DeviceRow[]): DeviceProject[] {
  const byKey = new Map<string, { name: string; rows: DeviceRow[] }>();
  for (const row of rows) {
    const name = remoteProjectName(row.sync) ?? "untitled";
    const key = (row.sync.project_uid ?? row.sync.project_path ?? name).toLowerCase();
    const group = byKey.get(key);
    if (group) group.rows.push(row);
    else byKey.set(key, { name, rows: [row] });
  }
  const projects: DeviceProject[] = [];
  for (const [key, group] of byKey) {
    group.rows.sort(
      (a, b) =>
        Number(b.sync.workspace_kind === "main") -
        Number(a.sync.workspace_kind === "main"),
    );
    projects.push({
      key,
      name: group.name,
      projectUid: group.rows.map((r) => r.sync.project_uid).find(Boolean) ?? null,
      rows: group.rows,
    });
  }
  projects.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
  );
  return projects;
}

export interface DeviceStatusSummary {
  tone: DeviceTone;
  label: string;
  detail: string | null;
}

export function describeStatus(
  status: HostStatusView | null,
  now: number,
): DeviceStatusSummary {
  if (!status || !status.probed) {
    return { tone: "checking", label: "checking…", detail: null };
  }
  if (status.reachable && isUpdating(status)) {
    return { tone: "updating", label: "updating…", detail: status.last_error };
  }
  if (status.reachable) {
    return status.last_error
      ? { tone: "attention", label: "needs attention", detail: status.last_error }
      : { tone: "online", label: "online", detail: null };
  }
  return {
    tone: "offline",
    label: status.last_seen_at
      ? `unreachable · last seen ${relativeTime(status.last_seen_at, now)}`
      : "never reached",
    detail: status.last_error,
  };
}

function divergedLabel(
  info: DivergenceInfo,
  nameByServerId: ReadonlyMap<string, string>,
): string {
  const labels = Array.from(
    new Set(
      info.otherHostServerIds.map((id) =>
        id === null ? "this device" : nameByServerId.get(id) ?? "another device",
      ),
    ),
  );
  if (labels.length === 0) return "another device";
  if (labels.length === 1) return labels[0];
  return `${labels[0]} + ${labels.length - 1} more`;
}

export interface AttachedInPlace {
  hostId: number;
  remoteCwd: string;
}

export interface BuildDeviceCardsInput {
  hosts: readonly HostView[];
  statuses: Readonly<Record<number, HostStatusView>>;
  syncRows: readonly WorkspaceSyncView[];
  attachedInPlace: readonly AttachedInPlace[];
  now: number;
}

export function buildDeviceCards({
  hosts,
  statuses,
  syncRows,
  attachedInPlace,
  now,
}: BuildDeviceCardsInput): DeviceCard[] {
  const serverIdByHostId = new Map<number, string>();
  const nameByServerId = new Map<string, string>();
  for (const h of hosts) {
    if (!h.server_id) continue;
    serverIdByHostId.set(h.id, h.server_id);
    nameByServerId.set(h.server_id, h.name);
  }

  const openInPlace = new Set<string>();
  for (const att of attachedInPlace) {
    const serverId = serverIdByHostId.get(att.hostId);
    if (serverId) openInPlace.add(`${serverId}::${att.remoteCwd}`);
  }

  const divergence = detectDivergedRows(syncRows);
  const toRow = (sync: WorkspaceSyncView): DeviceRow => {
    const info = divergence.get(sync.id);
    return {
      sync,
      divergedLabel: info ? divergedLabel(info, nameByServerId) : null,
    };
  };

  const candidates = syncRows.filter(
    (row) =>
      row.workspace_id === null &&
      !(
        row.host_server_id &&
        row.origin_path &&
        openInPlace.has(`${row.host_server_id}::${row.origin_path}`)
      ),
  );

  const cards: DeviceCard[] = [];
  const claimed = new Set<number>();
  for (const host of hosts) {
    const rows = host.server_id
      ? candidates.filter((row) => row.host_server_id === host.server_id)
      : [];
    for (const row of rows) claimed.add(row.id);
    const status = statuses[host.id] ?? null;
    const summary = describeStatus(status, now);
    cards.push({
      key: `host:${host.id}`,
      host,
      name: host.name,
      serverId: host.server_id,
      tone: summary.tone,
      statusLabel: summary.label,
      statusDetail: summary.detail,
      remoteControlServing: status?.remote_control_serving === true,
      diskBytes: status?.disk_bytes ?? null,
      projects: groupRowsByProject(rows.map(toRow)),
    });
  }

  const orphans = new Map<string | null, WorkspaceSyncView[]>();
  for (const row of candidates) {
    if (claimed.has(row.id)) continue;
    const list = orphans.get(row.host_server_id) ?? [];
    list.push(row);
    orphans.set(row.host_server_id, list);
  }
  for (const [serverId, rows] of orphans) {
    cards.push({
      key: `orphan:${serverId ?? "none"}`,
      host: null,
      name: "Another device",
      serverId,
      tone: "offline",
      statusLabel: "not configured on this device",
      statusDetail: null,
      remoteControlServing: false,
      diskBytes: null,
      projects: groupRowsByProject(rows.map(toRow)),
    });
  }
  return cards;
}

function selectAttachedKey(state: { appState: { workspaces: readonly { attach_only?: boolean; host_id?: number | null; remote_cwd?: string | null }[] } | null }): string {
  const parts: string[] = [];
  for (const ws of state.appState?.workspaces ?? []) {
    if (ws.attach_only && ws.host_id != null && ws.remote_cwd) {
      parts.push(`${ws.host_id}\t${ws.remote_cwd}`);
    }
  }
  return parts.join("\n");
}

export function useDeviceCards(): DeviceCard[] {
  const hosts = useHosts();
  const statuses = useHostStatuses();
  const syncRows = useWorkspacesSync();
  const attachedKey = useAppStore(selectAttachedKey);
  const now = useCoarseClock(true);

  const attachedInPlace = useMemo<AttachedInPlace[]>(
    () =>
      attachedKey
        ? attachedKey.split("\n").map((line) => {
            const [hostId, remoteCwd] = line.split("\t");
            return { hostId: Number(hostId), remoteCwd };
          })
        : [],
    [attachedKey],
  );

  return useMemo(
    () => buildDeviceCards({ hosts, statuses, syncRows, attachedInPlace, now }),
    [hosts, statuses, syncRows, attachedInPlace, now],
  );
}
