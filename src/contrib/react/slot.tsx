import { ContribBoundary, ContribRender } from "./boundary";
import { useContributions } from "./use-contributions";

export interface SlotProps<P extends object> {
  area: string;
  props?: P;
  variant?: "chip" | "block" | "silent";
}

export function Slot<P extends object>({ area, props, variant = "chip" }: SlotProps<P>) {
  const items = useContributions(area);
  if (items.length === 0) return null;
  return (
    <>
      {items.map((c) =>
        c.render ? (
          <ContribBoundary id={c.id} key={`${c.source ?? "core"}:${c.id}`} variant={variant}>
            <ContribRender render={c.render} props={props} />
          </ContribBoundary>
        ) : null,
      )}
    </>
  );
}
