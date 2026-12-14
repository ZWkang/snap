import { ChevronRightIcon } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { SPRING_SNAPPY, TRANSITION_PANEL } from "./presets";

export interface CollapsePanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactNode;
  meta?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function CollapsePanel({
  open,
  onOpenChange,
  trigger,
  meta,
  children,
  className,
}: CollapsePanelProps) {
  return (
    <div className={cn("overflow-hidden rounded-lg border bg-card", className)}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
        className="flex h-9 w-full items-center justify-between gap-2 px-3 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="flex items-center gap-2 min-w-0">
          <motion.span
            animate={{ rotate: open ? 90 : 0 }}
            transition={SPRING_SNAPPY}
            className="inline-flex shrink-0 text-muted-foreground"
          >
            <ChevronRightIcon className="size-3.5" />
          </motion.span>
          <span className="truncate">{trigger}</span>
        </span>
        {meta ? <span className="shrink-0 font-mono text-muted-foreground">{meta}</span> : null}
      </button>

      <AnimatePresence initial={false}>
        {open ? (
          <motion.div
            key="body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={TRANSITION_PANEL}
            className="overflow-hidden"
          >
            <div className="border-t px-3 py-2.5 text-xs text-muted-foreground">{children}</div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
