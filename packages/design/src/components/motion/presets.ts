import type { Transition } from "motion/react";

/**
 * Unified physics presets for @snap/design.
 * Interruptible springs keep desktop interactions immediate and consistent.
 */
export const SPRING_SNAPPY: Transition = {
  type: "spring",
  visualDuration: 0.22,
  bounce: 0.14,
};

export const SPRING_SMOOTH: Transition = {
  type: "spring",
  visualDuration: 0.3,
  bounce: 0.08,
};

export const EASE_STANDARD = [0.22, 1, 0.36, 1] as const;

export const TRANSITION_FAST: Transition = {
  duration: 0.14,
  ease: EASE_STANDARD,
};

export const TRANSITION_PANEL: Transition = {
  duration: 0.2,
  ease: EASE_STANDARD,
};
