import { create } from "zustand";

export type PathPickerMode = "folder" | "files";

export interface PathPickerRequest {
  id: number;
  mode: PathPickerMode;
  title: string;
}

interface RemotePathPickerState {
  request: PathPickerRequest | null;
  open: (mode: PathPickerMode, title: string) => Promise<string[] | null>;
  /** Resolve the in-flight request with the chosen paths (or `null` to
   *  cancel) and close the modal. Called by the modal component. */
  finish: (paths: string[] | null) => void;
}

let nextRequestId = 1;
let pendingResolve: ((paths: string[] | null) => void) | null = null;

export const useRemotePathPickerStore = create<RemotePathPickerState>(
  (set) => ({
    request: null,
    open: (mode, title) =>
      new Promise<string[] | null>((resolve) => {
        if (pendingResolve) {
          pendingResolve(null);
        }
        pendingResolve = resolve;
        set({ request: { id: nextRequestId++, mode, title } });
      }),
    finish: (paths) => {
      const resolve = pendingResolve;
      pendingResolve = null;
      set({ request: null });
      resolve?.(paths);
    },
  }),
);

export function openRemotePathPicker(
  mode: PathPickerMode,
  title: string,
): Promise<string[] | null> {
  return useRemotePathPickerStore.getState().open(mode, title);
}
