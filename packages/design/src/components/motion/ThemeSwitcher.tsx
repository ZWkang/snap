import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react";
import { motion, type Transition } from "motion/react";
import { useId, useRef, type KeyboardEvent } from "react";
import type { ThemePreference } from "../../lib/theme";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { EASE_STANDARD } from "./presets";

const THEME_OPTIONS: readonly {
  readonly value: ThemePreference;
  readonly label: string;
  readonly tooltipLabel: string;
  readonly inactiveRotate: number;
  readonly Icon: typeof SunIcon;
}[] = [
  {
    value: "light",
    label: "浅色",
    tooltipLabel: "浅色外观",
    inactiveRotate: -18,
    Icon: SunIcon,
  },
  {
    value: "dark",
    label: "深色",
    tooltipLabel: "深色外观",
    inactiveRotate: 14,
    Icon: MoonIcon,
  },
  {
    value: "system",
    label: "跟随系统",
    tooltipLabel: "跟随系统",
    inactiveRotate: 0,
    Icon: MonitorIcon,
  },
];

const THUMB_SPRING: Transition = {
  type: "spring",
  visualDuration: 0.18,
  bounce: 0.08,
};

const ICON_TRANSITION: Transition = {
  duration: 0.18,
  ease: EASE_STANDARD,
};

export interface ThemeSwitcherProps {
  value: ThemePreference;
  onValueChange: (value: ThemePreference) => void;
  resolved?: "light" | "dark";
  showLabels?: boolean;
  size?: "default" | "compact";
  className?: string;
}

export function ThemeSwitcher({
  value,
  onValueChange,
  resolved,
  showLabels = false,
  size = "default",
  className,
}: ThemeSwitcherProps) {
  const pillId = useId();
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const isCompact = size === "compact";

  const handleKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % THEME_OPTIONS.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + THEME_OPTIONS.length) % THEME_OPTIONS.length;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextOption = THEME_OPTIONS[nextIndex];
    if (!nextOption) return;
    onValueChange(nextOption.value);
    buttonRefs.current[nextIndex]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label="切换外观主题"
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 border border-border/80 p-0.5",
        isCompact
          ? "h-7 rounded-[7px] bg-muted/85 shadow-[inset_0_1px_1.5px_rgba(0,0,0,0.06)] dark:border-white/[0.09] dark:bg-background/95 dark:shadow-[inset_0_1px_2px_rgba(0,0,0,0.75)]"
          : "h-8 rounded-lg bg-muted/80 shadow-[inset_0_1px_1.5px_rgba(0,0,0,0.05)] dark:border-white/[0.09] dark:bg-background/90 dark:shadow-[inset_0_1px_2px_rgba(0,0,0,0.7)]",
        className,
      )}
    >
      {THEME_OPTIONS.map(({ value: optionValue, label, tooltipLabel, inactiveRotate, Icon }, i) => {
        const active = value === optionValue;
        const resolvedTooltip =
          optionValue === "system" && resolved
            ? `${tooltipLabel} · 当前${resolved === "dark" ? "深色" : "浅色"}`
            : tooltipLabel;

        const buttonNode = (
          <button
            ref={(el) => {
              buttonRefs.current[i] = el;
            }}
            type="button"
            role="radio"
            tabIndex={active ? 0 : -1}
            aria-checked={active}
            aria-label={label}
            onClick={() => onValueChange(optionValue)}
            onKeyDown={(event) => handleKeyDown(i, event)}
            className={cn(
              "relative inline-flex h-full items-center justify-center font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-ring/40 active:scale-[0.95]",
              isCompact
                ? showLabels
                  ? "flex-auto shrink-0 rounded-[5px] px-2 text-[11px]"
                  : "w-[22px] shrink-0 rounded-[5px] text-xs"
                : "flex-auto shrink-0 rounded-[6px] px-2.5 text-xs",
              active ? "text-foreground" : "text-muted-foreground/75 hover:text-foreground",
            )}
          >
            {active ? (
              <motion.span
                layoutId={pillId}
                transition={THUMB_SPRING}
                className={cn(
                  "absolute inset-0 border border-black/[0.07] bg-card shadow-[0_1px_2px_rgba(0,0,0,0.08),inset_0_0.5px_0_rgba(255,255,255,0.95)] dark:border-white/[0.12] dark:bg-[#222226] dark:shadow-[0_1px_3px_rgba(0,0,0,0.7),inset_0_0.5px_0_rgba(255,255,255,0.14)]",
                  isCompact ? "rounded-[5px]" : "rounded-[6px]",
                )}
              />
            ) : null}
            <span
              className={cn(
                "relative z-10 inline-flex items-center justify-center whitespace-nowrap",
                isCompact ? "gap-1" : "gap-1.5",
              )}
            >
              <motion.span
                aria-hidden="true"
                initial={false}
                animate={{
                  scale: active ? 1 : 0.92,
                  rotate: active ? 0 : inactiveRotate,
                }}
                transition={ICON_TRANSITION}
                className="inline-flex shrink-0 items-center justify-center"
              >
                <Icon className={isCompact ? "size-3" : "size-3.5"} strokeWidth={1.85} />
              </motion.span>
              {showLabels ? <span className="whitespace-nowrap">{label}</span> : null}
            </span>
          </button>
        );

        return (
          <Tooltip key={optionValue}>
            <TooltipTrigger render={buttonNode} />
            <TooltipContent side="bottom" sideOffset={6}>
              {resolvedTooltip}
            </TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}
