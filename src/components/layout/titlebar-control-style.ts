/**
 * Shared look for the controls living in the floating title bar band.
 *
 * Every control in the band is 28px tall on one small corner, carries no
 * border or resting fill, and takes the soft selected fill on hover. The
 * selected tab and a pressed toggle wear the same fill, so the band reads
 * as a row of quiet labels with one thing chosen rather than a toolbar.
 *
 * Kept as token classes (never a pixel radius or a raw colour) so a theme
 * that changes `--radius` or its palette re-skins the whole band.
 */

/** Corner of every 28px control in the band: tabs, icon buttons, tiles. */
export const BAND_CONTROL_RADIUS = "rounded-sm";

/** Resting-transparent control: no border, no fill, a soft hover fill. */
export const BAND_CONTROL_HOVER =
  "transition-colors duration-100 hover:bg-sel hover:text-foreground";

/** The "this one is selected" fill: the active tab and a pressed toggle. */
export const BAND_ACTIVE_FILL = "bg-sel";
