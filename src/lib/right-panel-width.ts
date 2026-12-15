export const RIGHT_PANEL_DEFAULT_WIDTH = 540;

export const RIGHT_PANEL_DEFAULT_FRACTION = 0.4;

export const RIGHT_PANEL_WIDTH_UI_KEY = "right_panel_width_v2";

/**
 * Never narrower than this — below it the tab strip stops being usable.
 *
 * It used to be 240, back when the panel's tab row had the panel's full
 * width to itself. That row is now the window's titlebar band, so its right
 * end is spoken for by the fixed panel cluster and the native window buttons
 * drawn above it — `topRightReserve()` in `@/lib/titlebar-geometry`, 198px on
 * desktop. At 240 that left about 60px for the tabs *and* the active pane's
 * actions. 360 leaves room for about one tab, with the rest scrolled.
 *
 * Deliberately larger than {@link MIN_CONTENT_WIDTH} now: the two floors stop
 * meaning the same thing. The chat side's floor is about *reading*; this one
 * is about the panel's own chrome fitting.
 */
export const RIGHT_PANEL_MIN_WIDTH = 360;

export const RIGHT_PANEL_MAX_FRACTION = 0.75;

export const MIN_CONTENT_WIDTH = 240;

export const RIGHT_PANEL_MAX_STORED_WIDTH = 4000;

export function defaultRightPanelWidth(available: number): number {
  if (!Number.isFinite(available) || available <= 0) {
    return RIGHT_PANEL_DEFAULT_WIDTH;
  }
  return Math.max(
    RIGHT_PANEL_MIN_WIDTH,
    Math.min(
      RIGHT_PANEL_DEFAULT_WIDTH,
      Math.round(available * RIGHT_PANEL_DEFAULT_FRACTION),
    ),
  );
}

export function resolveRightPanelWidth(
  stored: number | null,
  available: number,
): number {
  const width = stored ?? defaultRightPanelWidth(available);
  return available > 0 ? clampRightPanelWidth(width, available) : width;
}

export function maxRightPanelWidth(available: number): number {
  if (!Number.isFinite(available) || available <= 0) {
    return RIGHT_PANEL_MAX_STORED_WIDTH;
  }
  return Math.max(
    RIGHT_PANEL_MIN_WIDTH,
    Math.min(
      available * RIGHT_PANEL_MAX_FRACTION,
      available - MIN_CONTENT_WIDTH,
    ),
  );
}

export function clampRightPanelWidth(
  width: number,
  available: number,
): number {
  if (!Number.isFinite(width)) return RIGHT_PANEL_MIN_WIDTH;
  return Math.max(
    RIGHT_PANEL_MIN_WIDTH,
    Math.min(maxRightPanelWidth(available), width),
  );
}
