import { AnimatePresence, motion } from "motion/react";
import { cn } from "../../lib/utils";
import { SPRING_SNAPPY } from "../motion/presets";

export interface CountdownReadoutProps {
  readonly value: number;
  readonly className?: string;
}

/**
 * Restrained monochrome 3-2-1 optical countdown numeral.
 * Zero neon glow; respects MotionProvider reducedMotion="user".
 */
export function CountdownReadout({ value, className }: CountdownReadoutProps) {
  return (
    <div
      className={cn(
        "relative flex h-14 min-w-14 items-center justify-center overflow-hidden font-mono text-5xl leading-none font-semibold tracking-tight text-foreground tabular-nums",
        className,
      )}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={value}
          initial={{ opacity: 0, scale: 1.18, y: 4 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.88, y: -4 }}
          transition={SPRING_SNAPPY}
          className="inline-block"
        >
          {value}
        </motion.span>
      </AnimatePresence>
    </div>
  );
}

export interface AudioLevelDotProps {
  /** Normalized RMS amplitude in [0, 1] */
  readonly level: number;
  readonly muted?: boolean;
  readonly className?: string;
}

/**
 * 2px monochrome micro-dot indicating live audio activity without visual noise.
 * Scales opacity cleanly with RMS and uses semantic destructive token only on clipping.
 */
export function AudioLevelDot({ level, muted = false, className }: AudioLevelDotProps) {
  const clamped = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
  const clipping = !muted && clamped >= 0.88;
  const active = !muted && clamped >= 0.06;

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-0.5 shrink-0 rounded-full transition-[opacity,transform] duration-100",
        muted
          ? "bg-muted-foreground/30"
          : clipping
            ? "bg-destructive"
            : active
              ? "bg-foreground"
              : "bg-muted-foreground/45",
        className,
      )}
      style={{
        opacity: muted ? 0.35 : Math.min(1, 0.35 + clamped * 0.65),
        transform:
          !muted && active ? `scale(${(1 + Math.min(0.6, clamped * 0.6)).toFixed(2)})` : "scale(1)",
      }}
    />
  );
}

export interface AudioLevelMeterProps {
  /** Normalized RMS amplitude in [0, 1] */
  readonly level: number;
  readonly active?: boolean;
  readonly bars?: number;
  readonly className?: string;
}

/**
 * Compact segmented RMS meter used for explicit microphone testing.
 */
export function AudioLevelMeter({
  level,
  active = true,
  bars = 10,
  className,
}: AudioLevelMeterProps) {
  const clamped = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
  const litBars = active ? Math.round(clamped * bars) : 0;

  return (
    <div
      role="meter"
      aria-label="麦克风输入电平"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={active ? Math.round(clamped * 100) : 0}
      className={cn("flex h-3 items-center gap-0.5", className)}
    >
      {Array.from({ length: bars }, (_, idx) => {
        const lit = idx < litBars;
        const isHigh = idx >= bars - 2;
        const isMid = idx >= bars - 4 && idx < bars - 2;
        return (
          <span
            key={idx}
            className={cn(
              "h-2.5 w-1 rounded-[1px] transition-colors duration-75",
              !lit
                ? "bg-muted"
                : isHigh
                  ? "bg-destructive"
                  : isMid
                    ? "bg-warning"
                    : "bg-foreground",
            )}
          />
        );
      })}
    </div>
  );
}
