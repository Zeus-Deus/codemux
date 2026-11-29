/**
 * Row recipe for the Workspace details card (`workspace-details-panel.tsx`).
 *
 * Every row is a fact: a quiet label in a fixed 76px column, then its value.
 * Rows are 30px tall, carry no icons and no lines between them; a row that
 * does something takes the soft selected fill on hover. The card's few
 * actions sit under the facts as quiet text buttons.
 */

const ROW_BASE =
  "flex min-h-7.5 w-full min-w-0 items-center gap-2.5 rounded-sm px-2 text-left text-label text-foreground";

/** A row that does something when pressed. */
export const DETAILS_ROW = `${ROW_BASE} outline-none transition-colors duration-100 hover:bg-sel focus-visible:bg-sel disabled:pointer-events-none data-[state=open]:bg-sel`;

/** A row that only reports something — no hover, since it does nothing. */
export const DETAILS_STATIC_ROW = ROW_BASE;

/** The label column. */
export const DETAILS_KEY = "w-19 shrink-0 truncate text-subtle-foreground";

/** The value, filling the rest of the row. */
export const DETAILS_VALUE = "min-w-0 flex-1 truncate";

/** Branches, hosts and counts that read like code. */
export const DETAILS_MONO = "font-mono text-caption";

/** Right-aligned counts and states. */
export const DETAILS_TRAILING =
  "flex shrink-0 items-center gap-1 text-caption tabular-nums text-subtle-foreground";

/** A quiet text button in the card's footer. */
export const DETAILS_ACTION =
  "flex h-6 min-w-0 items-center gap-1 rounded-sm px-1 text-label font-medium text-muted-foreground outline-none transition-colors duration-100 hover:text-foreground focus-visible:bg-sel disabled:pointer-events-none disabled:text-subtle-foreground data-[state=open]:text-foreground";

/** The chevron beside a footer action that opens its menu. */
export const DETAILS_ACTION_CHEVRON =
  "flex h-6 w-4 shrink-0 items-center justify-center rounded-sm text-subtle-foreground outline-none transition-colors duration-100 hover:text-foreground focus-visible:bg-sel disabled:pointer-events-none data-[state=open]:text-foreground";

/** Menu rows opened from the card. */
export const DETAILS_MENU_ICON = "size-3.5 text-muted-foreground";
