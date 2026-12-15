import type { HostStatusView, HostView } from "@/tauri/commands";

export function isUpdating(status: HostStatusView): boolean {
  return status.last_error?.startsWith("Updating Codemux") ?? false;
}

export type DevicesDot = "green" | "amber" | null;

export interface DevicesIndicator {
  dot: DevicesDot;
  tooltip: string;
}

export interface DivergedRowLabel {
  title: string;
  hostName: string | null;
}

export interface DevicesIndicatorInput {
  hosts: readonly HostView[];
  statuses: Readonly<Record<number, HostStatusView>>;
  divergedRows: readonly DivergedRowLabel[];
  transferError: string | null;
}

export function computeDevicesIndicator({
  hosts,
  statuses,
  divergedRows,
  transferError,
}: DevicesIndicatorInput): DevicesIndicator {
  if (transferError) {
    return { dot: "amber", tooltip: `Devices · ${transferError}` };
  }

  if (divergedRows.length > 0) {
    const [first] = divergedRows;
    const where = first.hostName ? ` on ${first.hostName}` : "";
    const more =
      divergedRows.length > 1 ? ` (+${divergedRows.length - 1} more)` : "";
    return {
      dot: "amber",
      tooltip: `Devices · ${first.title} diverged${where}${more}`,
    };
  }

  let online = 0;
  let offline = 0;
  let unprobed = 0;
  for (const host of hosts) {
    const status = statuses[host.id];
    if (!status || !status.probed) {
      unprobed += 1;
      continue;
    }
    if (!status.reachable) {
      offline += 1;
      continue;
    }
    if (status.last_error && !isUpdating(status)) {
      return { dot: "amber", tooltip: `Devices · ${host.name}: ${status.last_error}` };
    }
    online += 1;
  }

  if (online > 0) {
    return { dot: "green", tooltip: `Devices · ${online} online` };
  }
  if (offline > 0) {
    return {
      dot: null,
      tooltip: unprobed === 0 ? "Devices · all offline" : `Devices · ${offline} offline`,
    };
  }
  return { dot: null, tooltip: "Devices" };
}
