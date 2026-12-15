import { isRemoteClient } from "@/components/remote/is-remote-client";
import { Check, Monitor, Plus, Server, Settings2 } from "lucide-react";

import {
  describeStatus,
  type DeviceTone,
} from "@/components/devices/use-device-cards";
import { CommandItem } from "@/components/ui/command";
import { StatusIndicator, type StatusKind } from "@/components/ui/status-indicator";
import { cn } from "@/lib/utils";
import { useAddDeviceDialogStore } from "@/stores/add-device-dialog-store";
import { useHostStatuses } from "@/stores/host-status-store";
import { useHosts } from "@/stores/hosts-store";
import { useLocalDeviceName } from "@/stores/local-device-store";
import { useUIStore } from "@/stores/ui-store";
import type { HostView } from "@/tauri/commands";

export const DEVICE_ROW =
  "flex h-7.5 w-full items-center gap-2.5 rounded-sm px-2 text-left text-body-sm text-foreground data-selected:bg-sel";

const TONE_LABEL: Record<DeviceTone, string> = {
  online: "Online",
  updating: "Updating…",
  attention: "Needs setup",
  offline: "Offline",
  checking: "Checking…",
};

const TONE_STATUS: Record<DeviceTone, StatusKind> = {
  online: "done",
  updating: "working",
  attention: "needs-you",
  offline: "idle",
  checking: "working",
};

export function SelectedMark() {
  return (
    <span className="flex shrink-0 text-foreground" aria-label="Selected">
      <Check className="size-3.5" />
    </span>
  );
}

export interface DeviceTarget {
  selected: HostView | null;
  unavailable: boolean;
  label: string;
}

function localDeviceLabel() {
  return isRemoteClient() ? "Paired desktop" : "This device";
}

export function useDeviceTarget(hostId: number | null): DeviceTarget {
  const hosts = useHosts();
  const selected =
    hostId === null ? null : (hosts.find((h) => h.id === hostId) ?? null);
  const unavailable = hostId !== null && selected === null;
  const label = selected
    ? selected.name
    : unavailable
      ? "Device unavailable"
      : localDeviceLabel();
  return { selected, unavailable, label };
}

export function DeviceOptions({
  hostId,
  onSelectHostId,
}: {
  hostId: number | null;
  onSelectHostId: (hostId: number | null) => void;
}) {
  const hosts = useHosts();
  const statuses = useHostStatuses();
  const localName = useLocalDeviceName();
  const localLabel = localDeviceLabel();
  const now = Date.now();

  return (
    <>
      <CommandItem
        value="this-device"
        onSelect={() => onSelectHostId(null)}
        showCheckmark={false}
        className={DEVICE_ROW}
        title={isRemoteClient() ? "Runs on the paired desktop" : "Runs on this computer"}
      >
        <Monitor className="size-3.5 text-muted-foreground" />
        <span className="min-w-0 truncate">{localName ?? localLabel}</span>
        {hostId === null && <SelectedMark />}
        {localName && (
          <span className="ml-auto shrink-0 text-caption text-subtle-foreground">
            {localLabel.toLowerCase()}
          </span>
        )}
      </CommandItem>
      {hosts.map((host) => {
        const tone = describeStatus(statuses[host.id] ?? null, now).tone;
        return (
          <CommandItem
            key={host.id}
            value={`device-${host.id}`}
            onSelect={() => onSelectHostId(host.id)}
            showCheckmark={false}
            className={DEVICE_ROW}
            title={`SSH ${host.ssh_target} · ${TONE_LABEL[tone]}`}
            data-host-id={host.id}
          >
            <Server
              className={cn(
                "size-3.5",
                tone === "online" ? "text-muted-foreground" : "text-subtle-foreground",
              )}
            />
            <span
              className={cn(
                "min-w-0 truncate",
                tone === "online" ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {host.name}
            </span>
            {hostId === host.id && <SelectedMark />}
            <StatusIndicator
              status={TONE_STATUS[tone]}
              label={TONE_LABEL[tone].toLowerCase()}
              showLabel
              size="sm"
              className={cn(
                "ml-auto shrink-0 text-caption",
                tone === "offline" || tone === "checking" ? "text-subtle-foreground" : undefined,
              )}
            />
          </CommandItem>
        );
      })}
    </>
  );
}

export function DeviceMenuFooter({ onDone }: { onDone: () => void }) {
  const hosts = useHosts();
  const setShowSettings = useUIStore((s) => s.setShowSettings);
  const remote = isRemoteClient();
  const openDeviceSettings = () => {
    onDone();
    if (!remote && hosts.length === 0) useAddDeviceDialogStore.getState().setOpen(true);
    setShowSettings(true, "hosts");
  };
  return (
    <button
      type="button"
      onClick={openDeviceSettings}
      className="flex h-7.5 w-full items-center gap-2.5 rounded-sm px-2 text-left text-body-sm text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground"
    >
      {!remote && hosts.length === 0 ? (
        <Plus className="size-3.5" />
      ) : (
        <Settings2 className="size-3.5" />
      )}
      {remote ? "View devices…" : hosts.length === 0 ? "Add a device…" : "Manage devices…"}
    </button>
  );
}
