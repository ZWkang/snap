import { motion } from "motion/react";
import type { ReactNode } from "react";
import { useId } from "react";
import { cn } from "../../lib/utils";
import { SPRING_SNAPPY } from "./presets";

export interface SlidingTabItem<T extends string = string> {
  value: T;
  label: ReactNode;
  icon?: ReactNode;
}

export interface SlidingTabsProps<T extends string = string> {
  items: readonly SlidingTabItem<T>[];
  value: T;
  onValueChange: (value: T) => void;
  className?: string;
  "aria-label"?: string;
}

export function SlidingTabs<T extends string = string>({
  items,
  value,
  onValueChange,
  className,
  "aria-label": ariaLabel,
}: SlidingTabsProps<T>) {
  const indicatorId = useId();

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={cn("inline-flex items-center gap-0.5 rounded-lg border bg-muted p-0.5", className)}
    >
      {items.map((item) => {
        const active = item.value === value;
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onValueChange(item.value)}
            className={cn(
              "relative inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
              active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {active ? (
              <motion.span
                layoutId={indicatorId}
                transition={SPRING_SNAPPY}
                className="absolute inset-0 rounded-md border border-border/80 bg-card shadow-[var(--shadow-btn-secondary)]"
              />
            ) : null}
            <span className="relative z-10 inline-flex items-center gap-1.5">
              {item.icon}
              {item.label}
            </span>
          </button>
        );
      })}
    </div>
  );
}
