import { useEffect } from "react";
import titanUrl from "@/assets/backdrops/titan.webp";
import { selectBackdrop, useSyncedSettingsStore } from "@/stores/synced-settings-store";
import { EngravedPlate } from "./engraved-plate";

/**
 * The engraved backdrop behind the workspace (Appearance → Backdrop).
 *
 * It sits behind the app: `html.cm-backdrop` clears the workspace's base
 * surfaces so the plate shows in open space, while cards, the composer,
 * terminals, editors and popovers keep their own fills.
 */

/** The plate, intersected with a field anchored bottom-right so the ink thins
 *  out before it reaches the reading column. */
const FADE = "radial-gradient(120% 115% at 100% 100%, #000 35%, rgba(0,0,0,.35) 62%, transparent 85%)";

export function AppBackdrop() {
  const backdrop = useSyncedSettingsStore(selectBackdrop);
  const on = backdrop !== "none";

  useEffect(() => {
    if (!on) return;
    const root = document.documentElement;
    root.classList.add("cm-backdrop");
    return () => root.classList.remove("cm-backdrop");
  }, [on]);

  if (!on) return null;
  return (
    <div data-app-backdrop={backdrop} className="contents">
      <EngravedPlate
        src={titanUrl}
        fade={FADE}
        caption="Fig. 01 — The hundred-handed"
        className="fixed inset-0 -z-10"
      />
    </div>
  );
}
