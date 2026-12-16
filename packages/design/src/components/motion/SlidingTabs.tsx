import { motion, type Transition } from "motion/react";
import type { KeyboardEvent, ReactNode } from "react";
import { Fragment, useId, useRef } from "react";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

const THUMB_SPRING: Transition = {
  type: "spring",
  visualDuration: 0.18,
  bounce: 0.08,
};

export interface SlidingTabItem<T extends string = string> {
  readonly value: T;
  readonly label: ReactNode;
  readonly icon?: ReactNode;
  readonly tooltip?: ReactNode;
}

export interface SlidingTabsProps<T extends string = string> {
  readonly items: readonly SlidingTabItem<T>[];
  readonly value: T;
  readonly onValueChange: (value: T) => void;
  readonly size?: "default" | "compact";
  readonly fullWidth?: boolean;
  readonly className?: string;
  readonly "aria-label"?: string;
}

export function SlidingTabs<T extends string = string>({
  items,
  value,
  onValueChange,
  size = "default",
  fullWidth = false,
  className,
  "aria-label": ariaLabel,
}: SlidingTabsProps<T>) {
  const indicatorId = useId();
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const isCompact = size === "compact";

  const handleKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    if (items.length === 0) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % items.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + items.length) % items.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = items.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextItem = items[nextIndex];
    if (!nextItem) return;
    onValueChange(nextItem.value);
    buttonRefs.current[nextIndex]?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={cn(
        "items-center gap-0.5 border border-black/[0.07] bg-black/[0.045] p-0.5 shadow-[inset_0_1px_1.5px_rgba(0,0,0,0.05)] dark:border-white/[0.09] dark:bg-background/95 dark:shadow-[inset_0_1px_2px_rgba(0,0,0,0.75)]",
        fullWidth ? "grid w-full auto-cols-fr grid-flow-col" : "inline-flex",
        isCompact ? "h-7 rounded-[7px]" : "h-8 rounded-lg",
        className,
      )}
    >
      {items.map((item, index) => {
        const active = item.value === value;
        const buttonNode = (
          <button
            ref={(el) => {
              buttonRefs.current[index] = el;
            }}
            type="button"
            role="tab"
            tabIndex={active ? 0 : -1}
            aria-selected={active}
            onClick={() => onValueChange(item.value)}
            onKeyDown={(event) => handleKeyDown(index, event)}
            className={cn(
              "relative inline-flex h-full min-w-0 items-center justify-center font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-ring/40 active:scale-[0.97]",
              isCompact
                ? fullWidth
                  ? "rounded-[5px] px-1 text-[11px] leading-none"
                  : "gap-1 rounded-[5px] px-2 text-[11px] leading-none"
                : "gap-1.5 rounded-[6px] px-2.5 text-xs",
              active
                ? "text-foreground"
                : "text-foreground/65 hover:text-foreground dark:text-muted-foreground dark:hover:text-foreground",
            )}
          >
            {active ? (
              <motion.span
                layoutId={indicatorId}
                transition={THUMB_SPRING}
                className={cn(
                  "absolute inset-0 border border-black/[0.07] bg-card shadow-[0_1px_2px_rgba(0,0,0,0.08),inset_0_0.5px_0_rgba(255,255,255,0.95)] dark:border-white/[0.12] dark:bg-[#222226] dark:shadow-[0_1px_3px_rgba(0,0,0,0.7),inset_0_0.5px_0_rgba(255,255,255,0.14)]",
                  isCompact ? "rounded-[5px]" : "rounded-[6px]",
                )}
              />
            ) : null}
            <span className="relative z-10 inline-flex min-w-0 items-center justify-center gap-1.5">
              {item.icon}
              <span className="truncate">{item.label}</span>
            </span>
          </button>
        );

        if (item.tooltip !== undefined && item.tooltip !== null) {
          return (
            <Tooltip key={item.value}>
              <TooltipTrigger render={buttonNode} />
              <TooltipContent side="bottom" sideOffset={6}>
                {item.tooltip}
              </TooltipContent>
            </Tooltip>
          );
        }

        return <Fragment key={item.value}>{buttonNode}</Fragment>;
      })}
    </div>
  );
}
