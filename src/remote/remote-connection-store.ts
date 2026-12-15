import { create } from "zustand";

/**
 * Live web-remote connection state, surfaced to React.
 *
 * The pre-app bootstrap (`bootstrap.tsx`) drives this from the transport's
 * status callbacks — it runs before React mounts, so it writes through
 * `getState()` and the app's chrome reads it once it comes alive. Two
 * surfaces consume it (`remote-connection-indicator.tsx`):
 *
 *   - `connected`   → a quiet chip in the title bar's right cluster (the
 *                     slot freed by the hidden native window controls).
 *   - `reconnecting`/`offline` → a banner below the app bar.
 *
 * `null` is the desktop / pre-connection default: nothing to show. Desktop
 * never runs the bootstrap, so the store stays `null` there and both
 * surfaces render nothing — behavior is byte-identical to before.
 *
 * (Replaces the plain-DOM floating pill that used to anchor bottom-left and
 * overlapped the sidebar footer, setup hint, and notification bell.)
 */
export type RemoteConnectionStatus = "connected" | "reconnecting" | "offline";

interface RemoteConnectionState {
  status: RemoteConnectionStatus | null;
  host: string;
  offlineMessage: string | null;
  canSubmitSecrets: boolean;
  reconnectEpoch: number;
  setConnected: (host: string) => void;
  setReconnecting: (host: string) => void;
  setOffline: (message?: string) => void;
}

export const useRemoteConnectionStore = create<RemoteConnectionState>((set) => ({
  status: null,
  host: "",
  offlineMessage: null,
  canSubmitSecrets: false,
  reconnectEpoch: 0,
  setConnected: (host) =>
    set((s) => ({
      status: "connected",
      host,
      offlineMessage: null,
      reconnectEpoch: s.reconnectEpoch + (s.status === "reconnecting" ? 1 : 0),
    })),
  setReconnecting: (host) =>
    set((s) => ({ status: "reconnecting", host: host || s.host })),
  setOffline: (message) =>
    set({
      status: "offline",
      offlineMessage: message ?? "Remote access revoked",
    }),
}));

export const useRemoteReconnectEpoch = (): number =>
  useRemoteConnectionStore((s) => s.reconnectEpoch);
