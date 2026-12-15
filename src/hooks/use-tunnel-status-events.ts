import { useCallback } from "react";

import { useTauriEvent } from "./use-tauri-event";
import { onTunnelStatusChanged, type TunnelStatusPayload } from "@/tauri/events";
import { useTunnelStatusStore } from "@/stores/tunnel-status-store";

export function useTunnelStatusEvents() {
  const handle = useCallback((payload: TunnelStatusPayload) => {
    useTunnelStatusStore
      .getState()
      .setStatus(payload.workspace_id, payload.status);
  }, []);

  useTauriEvent(onTunnelStatusChanged, handle, [handle]);
}
