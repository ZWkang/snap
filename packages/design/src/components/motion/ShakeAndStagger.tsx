import { motion } from "motion/react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { EASE_STANDARD } from "./presets";

export interface ShakeBoxProps {
  /** Increment this counter to trigger a horizontal rejection shake. */
  triggerKey: number;
  children: ReactNode;
  className?: string;
}

export function ShakeBox({ triggerKey, children, className }: ShakeBoxProps) {
  return (
    <motion.div
      key={triggerKey}
      initial={false}
      animate={triggerKey > 0 ? { x: [0, -6, 6, -4, 4, -2, 0] } : { x: 0 }}
      transition={{ duration: 0.32, ease: EASE_STANDARD }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

export interface StaggerListProps {
  children: ReactNode;
  className?: string;
  staggerSeconds?: number;
}

export function StaggerList({ children, className, staggerSeconds = 0.045 }: StaggerListProps) {
  return (
    <motion.div
      initial="hidden"
      animate="visible"
      variants={{
        hidden: {},
        visible: {
          transition: {
            staggerChildren: staggerSeconds,
          },
        },
      }}
      className={cn("flex flex-col gap-2", className)}
    >
      {children}
    </motion.div>
  );
}

export function StaggerItem({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <motion.div
      variants={{
        hidden: { opacity: 0, y: 6 },
        visible: {
          opacity: 1,
          y: 0,
          transition: { duration: 0.22, ease: EASE_STANDARD },
        },
      }}
      className={className}
    >
      {children}
    </motion.div>
  );
}
