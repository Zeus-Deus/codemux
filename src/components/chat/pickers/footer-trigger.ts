export const FOOTER_TRIGGER =
  "inline-flex h-6.5 shrink-0 items-center gap-1.5 rounded-sm px-1.75 text-label leading-5 text-muted-foreground transition-[color,background-color] duration-100 hover:bg-sel hover:text-foreground data-[state=open]:bg-sel data-[state=open]:text-foreground disabled:text-subtle-foreground disabled:hover:bg-transparent";

export const FOOTER_SEPARATOR =
  "w-0.5 shrink-0";

/** Popover shell for the footer pickers. Height is bounded by the space
 *  Radix measures between the trigger and the window edge — not a fixed
 *  cap — so a menu that fits on screen shows every row without a
 *  scrollbar, and only scrolls when the window genuinely is too short. */
export const PICKER_CONTENT =
  "flex w-92 max-w-[calc(100vw-16px)] max-h-(--radix-popover-content-available-height) flex-col overflow-hidden p-0";

export const PICKER_COLLISION_PADDING = 8;

export const PICKER_COMMAND = "min-h-0";
export const PICKER_LIST = "thin-scrollbar max-h-none min-h-0";

export const PICKER_GROUP =
  "px-0 py-0.5 **:[[cmdk-group-heading]]:px-2 **:[[cmdk-group-heading]]:pt-1.5 **:[[cmdk-group-heading]]:pb-1 **:[[cmdk-group-heading]]:text-caption **:[[cmdk-group-heading]]:font-medium **:[[cmdk-group-heading]]:text-subtle-foreground";

export const PICKER_ROW =
  "h-auto items-start gap-2 rounded-sm px-2 py-1.5";
export const PICKER_ROW_TITLE =
  "text-body-sm leading-5 text-foreground";
export const PICKER_ROW_DESCRIPTION =
  "text-label leading-4 text-pretty text-subtle-foreground";
export const PICKER_ROW_CHECK =
  "mt-0.5 size-3.5 text-foreground";
export const PICKER_SEPARATOR =
  "mx-0 my-1 bg-transparent";

export const FOOTER_TRIGGER_ICON_ONLY =
  "w-6.5 justify-center px-0";

export function leafModelName(label: string, brand?: string): string {
  const leaf = label.split("/").pop()?.trim() || label;
  if (!brand) return leaf;
  const prefix = `${brand.toLowerCase()} `;
  const rest = leaf.slice(prefix.length);
  return leaf.toLowerCase().startsWith(prefix) && /^\p{L}/u.test(rest) ? rest : leaf;
}

export type PickerPlacement = "footer" | "context-row";

export const CONTEXT_ROW_TRIGGER =
  "inline-flex h-6.5 min-w-0 shrink-0 items-center gap-1.5 rounded-sm px-1.5 text-label leading-5 text-muted-foreground transition-[color,background-color] duration-100 hover:bg-sel hover:text-foreground disabled:text-subtle-foreground data-[state=open]:bg-sel data-[state=open]:text-foreground";

export const CONTEXT_ROW_HIDE_SECONDARY = "group-data-[hide-secondary]/ctx:hidden";
export const CONTEXT_ROW_HIDE_GIT_COUNTS = "group-data-[hide-git-counts]/ctx:hidden";
export const CONTEXT_ROW_SHOW_GIT_DOT = "hidden group-data-[hide-git-counts]/ctx:block";
export const CONTEXT_ROW_HIDE_EFFORT = "group-data-[hide-effort]/ctx:hidden";

export const CONTEXT_ROW_POPOVER = { side: "top", align: "end" } as const;
