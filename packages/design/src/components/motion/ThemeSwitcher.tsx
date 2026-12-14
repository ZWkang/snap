import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react";
import { motion } from "motion/react";
import { useId } from "react";
import type { ThemePreference } from "../../lib/theme";
import { cn } from "../../lib/utils";
import { SPRING_SNAPPY } from "./presets";

const THEME_OPTIONS: readonly {
  value: ThemePreference;
  label: string;
  Icon: typeof SunIcon;
}[] = [
  { value: "light", label: "浅色", Icon: SunIcon },
  { value: "dark", label: "深色", Icon: MoonIcon },
  { value: "system", label: "系统", Icon: MonitorIcon },
];

export interface ThemeSwitcherProps {
  value: ThemePreference;
  onValueChange: (value: ThemePreference) => void;
  showLabels?: boolean;
  className?: string;
}

export function ThemeSwitcher({
  value,
  onValueChange,
  showLabels = false,
  className,
}: ThemeSwitcherProps) {
  const pillId = useId();

  return (
    <div
      role="radiogroup"
      aria-label="Theme preference"
      className={cn(
        "inline-flex items-center gap-0.5 rounded-lg border border-border/80 bg-muted/75 p-0.5 shadow-[inset_0_1px_1px_rgba(0,0,0,0.04)] dark:bg-muted/60 dark:shadow-[inset_0_1px_2px_rgba(0,0,0,0.3)]",
        className,
      )}
    >
      {THEME_OPTIONS.map(({ value: optionValue, label, Icon }) => {
        const active = value === optionValue;
        return (
          <button
            key={optionValue}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={label}
            title={label}
            onClick={() => onValueChange(optionValue)}
            className={cn(
              "relative inline-flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors outline-none select-none focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-[0.97]",
              active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {active ? (
              <motion.span
                layoutId={pillId}
                transition={SPRING_SNAPPY}
                className="absolute inset-0 rounded-md border border-border/80 bg-card shadow-[var(--shadow-btn-secondary)]"
              />
            ) : null}
            <span className="relative z-10 inline-flex items-center gap-1.5">
              <Icon className="size-3.5" />
              {showLabels ? <span>{label}</span> : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
