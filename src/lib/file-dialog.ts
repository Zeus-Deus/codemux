import { pickFolderDialog, pickFilesDialog } from "@/tauri/commands";
import { toast } from "@/lib/toast";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { openRemotePathPicker } from "@/components/remote/remote-path-picker-store";
import { describeError } from "@/lib/describe-error";

/** Marker prefix the Rust preflight puts on the error when no file
 *  picker backend exists. Kept in sync with `NO_BACKEND_MARKER` in
 *  `src-tauri/src/dialog_preflight.rs`. */
export const NO_FILE_PICKER_BACKEND = "NO_FILE_PICKER_BACKEND";

function surfaceDialogError(err: unknown): void {
  const message = describeError(err);
  if (message.includes(NO_FILE_PICKER_BACKEND)) {
    const markerAt = message.indexOf(NO_FILE_PICKER_BACKEND);
    const detail = message
      .slice(markerAt + NO_FILE_PICKER_BACKEND.length)
      .replace(/^[:\s]+/, "")
      .trim();
    toast.error("Can't open a file picker on this system", {
      description:
        detail ||
        "Install xdg-desktop-portal and xdg-desktop-portal-gtk, then restart your session. Installing zenity also works.",
    });
  } else {
    toast.error("Could not open the file dialog", { description: message });
  }
  console.error("[file-dialog]", err);
}

export async function pickFolder(title: string): Promise<string | null> {
  if (isRemoteClient()) {
    const paths = await openRemotePathPicker("folder", title);
    return paths && paths.length > 0 ? paths[0] : null;
  }
  try {
    return await pickFolderDialog(title);
  } catch (err) {
    surfaceDialogError(err);
    return null;
  }
}

export async function pickFiles(title?: string): Promise<string[]> {
  if (isRemoteClient()) {
    const paths = await openRemotePathPicker(
      "files",
      title ?? "Select files",
    );
    return paths ?? [];
  }
  try {
    return await pickFilesDialog(title);
  } catch (err) {
    surfaceDialogError(err);
    return [];
  }
}
