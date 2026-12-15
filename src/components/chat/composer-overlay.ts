export const COMPOSER_OVERLAY_CARD =
  "pointer-events-auto composer-overlay-card";

export const READING_BACK_THRESHOLD_PX = 24;

export function isReadingBack(geometry: {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}): boolean {
  const distance =
    geometry.scrollHeight - geometry.scrollTop - geometry.clientHeight;
  return distance > READING_BACK_THRESHOLD_PX;
}
