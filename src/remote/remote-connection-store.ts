import { create } from "zustand";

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
