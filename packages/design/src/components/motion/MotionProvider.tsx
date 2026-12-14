import { MotionConfig } from "motion/react";
import type { ReactNode } from "react";
import { SPRING_SNAPPY } from "./presets";

export function MotionProvider({ children }: { children: ReactNode }) {
  return (
    <MotionConfig reducedMotion="user" transition={SPRING_SNAPPY}>
      {children}
    </MotionConfig>
  );
}
