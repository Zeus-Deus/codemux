/** The chat composer's surface, shared by every box that should read as the
 *  same composer (the main thread's and the `/btw` side chat's). */

/** The composer box: the one bordered thing in the chat, on the raised
 *  surface with the stronger line. Focus darkens the line a step; nothing
 *  lifts or glows. Only the border transitions, so a re-render costs
 *  nothing. */
export const COMPOSER_CARD =
  "rounded-lg border border-line-strong bg-popover " +
  "transition-[border-color] duration-150 focus-within:border-subtle-foreground";

/** Strips docked against the composer box sit on the panel itself. */
export const COMPOSER_STRIP_SURFACE = "bg-background";

/** 26px square for the toolbar's icon controls (`+`, workflows). */
export const COMPOSER_ICON_CONTROL =
  "inline-flex size-6.5 shrink-0 items-center justify-center rounded-sm text-muted-foreground " +
  "transition-[color,background-color] duration-100 hover:bg-sel hover:text-foreground " +
  "aria-expanded:bg-sel aria-expanded:text-foreground aria-pressed:bg-sel aria-pressed:text-foreground " +
  "disabled:pointer-events-none disabled:text-subtle-foreground";

/** 28px square shared by send, stop and the delivery send. */
export const COMPOSER_ROUND_CONTROL =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-control";

/** The primary action's ink fill, so send and stop read the same in every
 *  state. Disabled is the stronger line with quiet ink, never a fade. */
export const COMPOSER_SEND =
  "bg-foreground text-background transition-[background-color,color] duration-100 hover:bg-foreground/90 " +
  "disabled:cursor-not-allowed disabled:bg-line-strong disabled:text-subtle-foreground";
