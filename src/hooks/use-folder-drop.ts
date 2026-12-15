import { useEffect, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { isRemoteClient } from "@/components/remote/is-remote-client";

export function useFolderDrop(onDrop: (path: string) => void): boolean {
  const [dragging, setDragging] = useState(false);
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;

  useEffect(() => {
    if (isRemoteClient()) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;
    try {
      getCurrentWebview()
        .onDragDropEvent(({ payload }) => {
          if (payload.type === "enter" || payload.type === "over") {
            setDragging(true);
          } else if (payload.type === "leave") {
            setDragging(false);
          } else if (payload.type === "drop") {
            setDragging(false);
            const [path] = payload.paths;
            if (path) onDropRef.current(path);
          }
        })
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    } catch {
      // Outside a Tauri webview (tests, plain browser) there is nothing to
      // listen to; the page still works through its buttons.
    }
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  return dragging;
}
