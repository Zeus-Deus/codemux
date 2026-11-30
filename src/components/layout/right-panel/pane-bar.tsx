/**
 * The bar at the top of a deck pane, under the tab row: what the pane is
 * looking at on the left (the change summary, the browser's address, the
 * open file's folder) and the pane's own controls on the right. A pane with
 * nothing to say and nothing to offer renders no bar; Review and the
 * workflow panes carry their own headers.
 */
import type { ReactNode } from "react";

export function PaneBar({
  title,
  actions,
}: {
  title?: ReactNode;
  actions?: ReactNode;
}) {
  if (title == null && actions == null) return null;
  return (
    <div
      data-testid="right-panel-pane-bar"
      className="flex h-10 shrink-0 items-center gap-2 pr-2.5 pl-4.5"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 text-body-sm text-muted-foreground">
        {title}
      </div>
      {actions != null && (
        <div
          data-testid="right-panel-pane-actions"
          className="flex shrink-0 items-center gap-0.5"
        >
          {actions}
        </div>
      )}
    </div>
  );
}
