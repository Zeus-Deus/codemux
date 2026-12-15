import { create } from "zustand";

interface AddDeviceDialogStore {
  open: boolean;
  setOpen: (open: boolean) => void;
}

export const useAddDeviceDialogStore = create<AddDeviceDialogStore>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));
