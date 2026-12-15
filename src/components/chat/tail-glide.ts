export const TAIL_GLIDE_RATE = 0.25;

const FRAME_MS = 1000 / 60;

const LAND_EPSILON_PX = 0.5;

export interface TailGlide {
  follow(target: () => number | null): void;
  cancel(): void;
  active(): boolean;
}

export function createTailGlide(
  getNode: () => HTMLElement | null | undefined,
): TailGlide {
  let frame: number | null = null;
  let target: (() => number | null) | null = null;
  let lastTime: number | null = null;

  const stop = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    target = null;
    lastTime = null;
  };

  const tick = (time: number) => {
    frame = null;
    const node = getNode();
    const goal = target?.();
    if (!node || goal == null) {
      stop();
      return;
    }
    const gap = goal - node.scrollTop;
    if (gap <= LAND_EPSILON_PX) {
      if (gap > 0) node.scrollTop = goal;
      stop();
      return;
    }
    const dt = lastTime === null ? FRAME_MS : Math.min(time - lastTime, 4 * FRAME_MS);
    lastTime = time;
    const share = 1 - Math.pow(1 - TAIL_GLIDE_RATE, dt / FRAME_MS);
    node.scrollTop += Math.min(gap, Math.max(1, gap * share));
    frame = requestAnimationFrame(tick);
  };

  return {
    follow(next) {
      target = next;
      if (frame === null) frame = requestAnimationFrame(tick);
    },
    cancel: stop,
    active: () => frame !== null,
  };
}
