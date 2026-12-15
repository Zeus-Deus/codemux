export const EASE_DRAWER = [0.32, 0.72, 0, 1] as const;

export const DURATION = {
  quick: 0.1,
  base: 0.15,
  slow: 0.25,
} as const;

/**
 * Enter/exit for anchored overlays: popovers, menus, hover cards, tooltips.
 * A fade plus a slight scale from the trigger, so pair it with the
 * primitive's `origin-(--radix-…-transform-origin)`. Opening takes `base` on
 * the drawer curve; closing is `quick`, so a dismissed surface never lingers
 * over whatever the user reaches for next. Transform and opacity only.
 */
export const POP_MOTION =
  "data-[state=open]:animate-in data-[state=closed]:animate-out fade-in-0 fade-out-0 zoom-in-97 zoom-out-97 duration-150 ease-drawer data-[state=closed]:duration-100 data-[state=closed]:ease-out";
