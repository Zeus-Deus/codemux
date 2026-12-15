import { useEffect, useState } from "react";
import { useContributions } from "@/contrib/react/use-contributions";
import { ContribBoundary, ContribRender } from "@/contrib/react/boundary";
import { SIDEBAR_EMPTY_STATE_AREA } from "@/sdk/areas";
import "@fontsource/instrument-serif/latin-400-italic.css";
import { useResolvedKeybinds } from "@/hooks/use-resolved-keybinds";
import { formatKeyCombo } from "@/components/ui/menu-chrome";
import { Button } from "@/components/ui/button";
import { KbdKeys } from "@/components/ui/kbd";
import { BRIAREUS_PLATE_SRCS, LAST_PLATE_KEY, PLATES, readLastPlate } from "@/lib/plates";
import { selectBackdrop, useSyncedSettingsStore } from "@/stores/synced-settings-store";
import { useNewAgentAction } from "./sidebar-action-row";

export { PLATES, type PlateEntry } from "@/lib/plates";

export function pickPlateIndex(last: number, count: number, rand: number): number {
  if (count <= 1) return 0;
  const hasLast = Number.isInteger(last) && last >= 0 && last < count;
  const pick = Math.floor(rand * (hasLast ? count - 1 : count));
  return hasLast && pick >= last ? pick + 1 : pick;
}

function Plate({ src }: { src: string }) {
  const layers = `url(${src}), radial-gradient(closest-side, #000 38%, transparent)`;
  return (
    <div
      aria-hidden
      className="cm-plate relative aspect-square w-full max-w-[200px] shrink-0 overflow-hidden opacity-65"
    >
      <div className="cm-plate-drift absolute inset-0">
        <div
          className="absolute inset-0 overflow-hidden"
          style={{
            maskImage: layers,
            WebkitMaskImage: layers,
            maskSize: "contain, 100% 100%",
            WebkitMaskSize: "contain, 100% 100%",
            maskPosition: "center",
            WebkitMaskPosition: "center",
            maskRepeat: "no-repeat",
            WebkitMaskRepeat: "no-repeat",
            maskComposite: "intersect",
            WebkitMaskComposite: "source-in",
          }}
        >
          <div className="absolute inset-0 bg-muted-foreground" />
          <div className="cm-plate-sheen absolute -inset-y-1/2 left-0 w-[45%] bg-linear-to-r from-transparent via-foreground to-transparent" />
        </div>
      </div>
    </div>
  );
}

export function SidebarEmptyState({ filterName }: { filterName: string | null }) {
  const { getKeysForAction } = useResolvedKeybinds();
  const newAgentKeys = getKeysForAction("newAgent");
  const handleNewAgent = useNewAgentAction();

  // Drawn once per mount: the inbox mounts this each time its last active
  // workspace goes away, so every idle stretch gets its own plate. The draw
  // is pure and the write happens in an effect, so StrictMode's doubled
  // initializer can't record a plate that never rendered.
  // With the hundred-handed backdrop on, skip his plates so the sidebar
  // shows a different subject beside him rather than a second titan.
  const backdropOn = useSyncedSettingsStore(selectBackdrop) !== "none";
  const [index] = useState(() => {
    const pool = PLATES.flatMap((p, i) => (backdropOn && BRIAREUS_PLATE_SRCS.has(p.src) ? [] : [i]));
    return pool[pickPlateIndex(pool.indexOf(readLastPlate()), pool.length, Math.random())];
  });
  useEffect(() => {
    try {
      localStorage.setItem(LAST_PLATE_KEY, String(index));
    } catch {
      // Storage unavailable: an occasional repeat is harmless.
    }
  }, [index]);

  const plate = PLATES[index];
  const pluginPlate = useContributions(SIDEBAR_EMPTY_STATE_AREA)[0];

  return (
    <div
      data-sidebar-empty
      className="flex min-h-[360px] min-w-0 flex-1 flex-col items-center justify-center gap-4 px-3 py-8 text-center wrap-anywhere"
    >
      {pluginPlate?.render ? (
        <ContribBoundary id={pluginPlate.id} variant="block">
          <ContribRender render={pluginPlate.render} />
        </ContribBoundary>
      ) : (
        <Plate src={plate.src} />
      )}
      <span className="text-caption text-subtle-foreground">
        <b className="font-medium text-muted-foreground">{plate.fig}</b> — {plate.caption}
      </span>
      <figure className="flex flex-col items-center gap-2">
        <blockquote
          style={{ fontFamily: "'Instrument Serif', Georgia, serif" }}
          className="max-w-[15.5rem] text-[1.4375rem] italic leading-[1.1] text-foreground"
        >
          {`“${plate.quote}”`}
        </blockquote>
        <figcaption className="text-caption text-subtle-foreground">
          — {plate.source}
        </figcaption>
      </figure>
      {filterName && (
        <span className="text-body-sm text-muted-foreground">
          Nothing running in <span className="font-medium text-foreground">{filterName}</span>
        </span>
      )}
      <Button
        type="button"
        variant="outline"
        data-cta
        onClick={handleNewAgent}
        className="mt-1 max-w-full"
      >
        <span className="truncate">Put them to work</span>
        {newAgentKeys && <KbdKeys keys={formatKeyCombo(newAgentKeys)} />}
      </Button>
    </div>
  );
}
