export const TITLEBAR_BAND_HEIGHT = 40;

export const RIGHT_PANEL_RESIZER_REACH = 3;

export const WINDOW_CONTROLS_RESERVE = 104;

const BASE_ROOT_PX = 16;

export const PANEL_CONTROL_WIDTH = 28;

export const TITLEBAR_RHYTHM_GAP = 4;

export const WINDOW_CONTROLS_INSET = 4;

export const WINDOW_CONTROLS_WIDTH = 3 * 32 + WINDOW_CONTROLS_INSET;

export const PANEL_CLUSTER_GAP = 6;

export interface CornerClusterShape {
  panelOpen: boolean;
  monitor?: boolean;
  remPx?: number;
}

export function cornerClusterWidth({
  panelOpen,
  monitor = false,
  remPx = BASE_ROOT_PX,
}: CornerClusterShape): number {
  const controls = 2 + (panelOpen ? 1 : 0) + (monitor ? 1 : 0);
  const base =
    controls * PANEL_CONTROL_WIDTH + (controls - 1) * TITLEBAR_RHYTHM_GAP;
  return (base * remPx) / BASE_ROOT_PX;
}

export function panelClusterRight(
  remoteClient: boolean,
  remPx: number = BASE_ROOT_PX,
): number {
  const base = remoteClient ? PANEL_CLUSTER_GAP : WINDOW_CONTROLS_WIDTH + 2;
  return (base * remPx) / BASE_ROOT_PX;
}

export function topRightReserve(
  remoteClient: boolean,
  shape: CornerClusterShape,
): number {
  const remPx = shape.remPx ?? BASE_ROOT_PX;
  return (
    panelClusterRight(remoteClient, remPx) +
    cornerClusterWidth(shape) +
    (TITLEBAR_RHYTHM_GAP * remPx) / BASE_ROOT_PX
  );
}
