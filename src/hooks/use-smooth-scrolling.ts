import { useLayoutEffect } from "react";
import { getPreciseWheelAvailable } from "@/tauri/desktop";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { isLinuxWebKitGtk } from "@/lib/webkit";
import { installWheelScrolling } from "@/lib/wheel-scrolling";
import { selectReduceMotion, useSettingsStore } from "@/stores/settings-store";

export function useSmoothScrollingInit(): void {
  const reduceMotion = useSettingsStore(selectReduceMotion);
  useLayoutEffect(() => {
    // Other platforms and remote browsers own their native wheel animation.
    // WebKit's animation stays off in the backend; the app handles short
    // wheel glides without requiring a setting or waiting for persisted data.
    if (reduceMotion || isRemoteClient() || !isLinuxWebKitGtk(navigator.userAgent)) return;
    let live = true;
    let precise = false;
    const stop = installWheelScrolling(document, () => precise);
    void getPreciseWheelAvailable().then((available) => {
      if (live) precise = available === true;
    }).catch(() => { /* Older backends and the dev mock keep the baseline. */ });
    return () => { live = false; stop(); };
  }, [reduceMotion]);
}
