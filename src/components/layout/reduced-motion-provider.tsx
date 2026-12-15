import { useLayoutEffect, type ReactNode } from "react";
import { MotionConfig } from "motion/react";
import { selectReduceMotion, useSettingsStore } from "@/stores/settings-store";

export function ReducedMotionProvider({ children }: { children: ReactNode }) {
  const reduceMotion = useSettingsStore(selectReduceMotion);

  useLayoutEffect(() => {
    document.documentElement.classList.toggle("reduce-motion", reduceMotion);
  }, [reduceMotion]);

  return (
    <MotionConfig reducedMotion={reduceMotion ? "always" : "user"}>
      {children}
    </MotionConfig>
  );
}
