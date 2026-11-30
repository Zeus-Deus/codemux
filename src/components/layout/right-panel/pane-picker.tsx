/**
 * What an open, empty right panel shows: a titled list of the surfaces this
 * panel can open, each with one line on what it is for.
 *
 * The rows are not a second menu. They render the exact `SurfaceAction`
 * array the `+` menu renders (built in `right-panel.tsx`), so availability
 * rules and handlers can't diverge — a Browser row opens the docked
 * browser pane, a Terminal row opens a real terminal in the main area,
 * same as the menu items.
 */
import type { SurfaceAction } from "./surface-actions";

export function PanePicker({ surfaces }: { surfaces: SurfaceAction[] }) {
  return (
    <div
      data-testid="right-panel-picker"
      // The bottom padding matches the tab row above, so the list sits at
      // the optical centre of the whole panel rather than of its body.
      className="flex h-full min-h-0 items-center justify-center overflow-y-auto px-6 pb-12"
    >
      <div className="flex w-full max-w-[312px] flex-col gap-0.5 py-6">
        <h3 className="px-2 pb-2 text-body font-semibold text-foreground">
          Open a surface
        </h3>
        {surfaces.map((surface) => (
          <button
            key={surface.id}
            type="button"
            data-testid={`right-panel-picker-${surface.id}`}
            onClick={surface.onOpen}
            className="flex min-h-12.5 w-full items-center gap-3 rounded-control px-2 py-1.5 text-left transition-colors duration-100 hover:bg-sel"
          >
            <surface.icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-body-sm font-medium text-foreground">
                {surface.label}
              </span>
              <span className="truncate text-label text-subtle-foreground">
                {surface.description}
              </span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
