const ROW_BASE =
  "flex min-h-7.5 w-full min-w-0 items-center gap-2.5 rounded-sm px-2 text-left text-label text-foreground";

export const DETAILS_ROW = `${ROW_BASE} outline-none transition-colors duration-100 hover:bg-sel focus-visible:bg-sel disabled:pointer-events-none data-[state=open]:bg-sel`;

export const DETAILS_STATIC_ROW = ROW_BASE;

export const DETAILS_KEY = "w-19 shrink-0 truncate text-subtle-foreground";

export const DETAILS_VALUE = "min-w-0 flex-1 truncate";

export const DETAILS_MONO = "font-mono text-caption";

export const DETAILS_TRAILING =
  "flex shrink-0 items-center gap-1 text-caption tabular-nums text-subtle-foreground";

export const DETAILS_ACTION =
  "flex h-6 min-w-0 items-center gap-1 rounded-sm px-1 text-label font-medium text-muted-foreground outline-none transition-colors duration-100 hover:text-foreground focus-visible:bg-sel disabled:pointer-events-none disabled:text-subtle-foreground data-[state=open]:text-foreground";

export const DETAILS_ACTION_CHEVRON =
  "flex h-6 w-4 shrink-0 items-center justify-center rounded-sm text-subtle-foreground outline-none transition-colors duration-100 hover:text-foreground focus-visible:bg-sel disabled:pointer-events-none data-[state=open]:text-foreground";

export const DETAILS_MENU_ICON = "size-3.5 text-muted-foreground";
