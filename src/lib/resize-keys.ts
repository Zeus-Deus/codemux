export const RESIZE_KEY_STEP_PX = 16;
export const RESIZE_KEY_STEP_LARGE_PX = 64;

export type ResizeKeyAction =
  | { kind: "move"; px: number }
  | { kind: "min" }
  | { kind: "max" };

export function resizeKeyAction(
  event: { key: string; shiftKey: boolean },
  orientation: "vertical" | "horizontal",
): ResizeKeyAction | null {
  if (event.key === "Home") return { kind: "min" };
  if (event.key === "End") return { kind: "max" };
  const step = event.shiftKey ? RESIZE_KEY_STEP_LARGE_PX : RESIZE_KEY_STEP_PX;
  const [back, forward] =
    orientation === "vertical"
      ? ["ArrowLeft", "ArrowRight"]
      : ["ArrowUp", "ArrowDown"];
  if (event.key === back) return { kind: "move", px: -step };
  if (event.key === forward) return { kind: "move", px: step };
  return null;
}
