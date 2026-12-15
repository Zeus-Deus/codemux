import { create } from "zustand";

export type UpdateState =
  | "idle"
  | "checking"
  | "update-available"
  | "downloading"
  | "ready"
  | "error";

interface UpdateStatusStore {
  state: UpdateState;
  updateVersion: string | null;
  downloadProgress: number;
  published: boolean;
  isRemote: boolean;
  canAutoUpdate: boolean;
  packageFormat: string | null;
  errorMessage: string | null;
  startDownload: (() => void) | null;
  installAndRestart: (() => void) | null;
  retry: (() => void) | null;
  requestDesktopUpdate: (() => void) | null;
  checkNow: (() => void) | null;
  lastCheck: { at: number; ok: boolean } | null;
  publish: (
    snapshot: Pick<
      UpdateStatusStore,
      | "state"
      | "updateVersion"
      | "downloadProgress"
      | "isRemote"
      | "canAutoUpdate"
      | "packageFormat"
      | "errorMessage"
      | "startDownload"
      | "installAndRestart"
      | "retry"
      | "requestDesktopUpdate"
      | "checkNow"
      | "lastCheck"
    >,
  ) => void;
}

const INITIAL = {
  state: "idle" as UpdateState,
  updateVersion: null,
  downloadProgress: 0,
  published: false,
  isRemote: false,
  canAutoUpdate: false,
  packageFormat: null,
  errorMessage: null,
  startDownload: null,
  installAndRestart: null,
  retry: null,
  requestDesktopUpdate: null,
  checkNow: null,
  lastCheck: null,
};

export const useUpdateStatusStore = create<UpdateStatusStore>((set) => ({
  ...INITIAL,
  publish: (snapshot) => set({ ...snapshot, published: true }),
}));

export function __resetUpdateStatusStoreForTests() {
  useUpdateStatusStore.setState({ ...INITIAL });
}
