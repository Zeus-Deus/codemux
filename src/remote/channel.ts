import { isRemoteClient } from "@/components/remote/is-remote-client";

export function releaseRemoteChannel(id: number): void {
  if (!isRemoteClient()) return;
  const { __TAURI_INTERNALS__ } = window as Window & {
    __TAURI_INTERNALS__?: { unregisterCallback(id: number): void };
  };
  __TAURI_INTERNALS__?.unregisterCallback(id);
}
