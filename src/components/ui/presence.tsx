import {
  AnimatePresence,
  motion,
  useIsPresent,
  useReducedMotionConfig,
} from "motion/react";
import { createContext, useContext, useRef, type ReactNode } from "react";

import { DURATION, EASE_DRAWER } from "@/lib/motion";

const PresenceAnimateContext = createContext(true);

export function PresenceList({
  animate = true,
  children,
}: {
  animate?: boolean;
  children: ReactNode;
}) {
  return (
    <PresenceAnimateContext.Provider value={animate}>
      <AnimatePresence initial={false}>{children}</AnimatePresence>
    </PresenceAnimateContext.Provider>
  );
}

export function PresenceRow({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const reduceMotion = useReducedMotionConfig();
  const listAnimate = useContext(PresenceAnimateContext) && !reduceMotion;
  const isPresent = useIsPresent();
  const animateRef = useRef(listAnimate);
  if (isPresent) animateRef.current = listAnimate;
  const animate = animateRef.current;
  return (
    <motion.div
      data-slot="presence-row"
      className={className}
      initial={animate ? { height: 0, opacity: 0, overflow: "hidden" } : false}
      animate={{
        height: "auto",
        opacity: 1,
        transitionEnd: { overflow: "visible" },
      }}
      exit={
        animate
          ? {
              height: 0,
              opacity: 0,
              overflow: "hidden",
              transition: { duration: DURATION.quick, ease: "easeOut" },
            }
          : undefined
      }
      transition={{ duration: DURATION.base, ease: EASE_DRAWER }}
    >
      {children}
    </motion.div>
  );
}
