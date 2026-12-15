export type SendScrollMode =
  | "following-end"
  | "anchoring-turn"
  | "free-scrolling";

export const SEND_ANCHOR_OFFSET = 16;

export interface SendAnchorRequest {
  readonly clientNonce: string;
  readonly nonce: number;
}

export interface SendAnchorReadyInfo {
  readonly anchorIndex: number | undefined;
  readonly anchorKey: string | undefined;
  readonly size: number;
}

export interface TranscriptMeasurementState {
  readonly data: readonly unknown[];
  readonly scroll: number;
  readonly scrollLength: number;
  readonly positionAtIndex: (index: number) => number;
  readonly sizeAtIndex: (index: number) => number;
}

export interface AnchoredTurnMetrics {
  readonly anchorTop: number;
  readonly lastBottom: number;
  readonly turnHeight: number;
  readonly usableViewportHeight: number;
  readonly overflowsUsableViewport: boolean;
  readonly targetScrollToRevealEnd: number;
  readonly scrollDeltaToRevealEnd: number;
}

export function getRowBottom(
  state: TranscriptMeasurementState,
  index: number,
): number | null {
  const top = state.positionAtIndex(index);
  const height = state.sizeAtIndex(index);
  if (
    typeof top !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(top) ||
    !Number.isFinite(height)
  ) {
    return null;
  }
  return top + Math.max(1, height);
}

export function resolveSendAnchorIndex<Item>(
  items: readonly Item[],
  clientNonce: string | null,
  getClientNonce: (item: Item) => string | null,
): number | null {
  if (!clientNonce) return null;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item !== undefined && getClientNonce(item) === clientNonce) {
      return index;
    }
  }
  return null;
}

export function getAnchoredTurnMetrics({
  state,
  anchorIndex,
  anchorOffset = SEND_ANCHOR_OFFSET,
}: {
  readonly state: TranscriptMeasurementState;
  readonly anchorIndex: number;
  readonly anchorOffset?: number;
}): AnchoredTurnMetrics | null {
  if (state.data.length === 0) return null;

  const boundedAnchorIndex = Math.max(
    0,
    Math.min(anchorIndex, state.data.length - 1),
  );
  const anchorTop = state.positionAtIndex(boundedAnchorIndex);
  const lastBottom = getRowBottom(state, state.data.length - 1);
  if (
    typeof anchorTop !== "number" ||
    !Number.isFinite(anchorTop) ||
    lastBottom === null
  ) {
    return null;
  }

  const usableViewportHeight = Math.max(0, state.scrollLength - anchorOffset);
  const turnHeight = Math.max(0, lastBottom - anchorTop);
  const targetScrollToRevealEnd = Math.max(0, lastBottom - usableViewportHeight);

  return {
    anchorTop,
    lastBottom,
    turnHeight,
    usableViewportHeight,
    overflowsUsableViewport: turnHeight > usableViewportHeight,
    targetScrollToRevealEnd,
    scrollDeltaToRevealEnd: Math.max(
      0,
      targetScrollToRevealEnd - state.scroll,
    ),
  };
}

export function getSendAnchorTargetOffset(
  state: Pick<TranscriptMeasurementState, "positionAtIndex">,
  anchorIndex: number,
  anchorOffset = SEND_ANCHOR_OFFSET,
): number | null {
  const top = state.positionAtIndex(anchorIndex);
  if (typeof top !== "number" || !Number.isFinite(top)) return null;
  return Math.max(0, top - anchorOffset);
}

export function realContentOverflowsViewport(
  state: TranscriptMeasurementState,
  anchorOffset = SEND_ANCHOR_OFFSET,
): boolean {
  if (state.data.length === 0) return false;
  const lastBottom = getRowBottom(state, state.data.length - 1);
  if (lastBottom === null) return false;
  return lastBottom > Math.max(0, state.scrollLength - anchorOffset);
}
