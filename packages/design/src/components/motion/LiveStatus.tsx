import type { ReactNode } from "react";
import { cn } from "../../lib/utils";

export interface LiveBeaconProps {
  active?: boolean;
  tone?: "signal" | "positive" | "warning" | "destructive";
  className?: string;
}

const TONE_DOT: Record<NonNullable<LiveBeaconProps["tone"]>, string> = {
  signal: "bg-signal",
  positive: "bg-positive",
  warning: "bg-warning",
  destructive: "bg-destructive",
};

export function LiveBeacon({ active = true, tone = "signal", className }: LiveBeaconProps) {
  const dotColor = TONE_DOT[tone];
  return (
    <span
      className={cn("relative inline-flex size-2 shrink-0 items-center justify-center", className)}
    >
      {active ? (
        <span className={cn("snap-beacon-ring absolute inset-0 rounded-full", dotColor)} />
      ) : null}
      <span className={cn("relative size-2 rounded-full", dotColor)} />
    </span>
  );
}

export interface TextShimmerProps {
  children: ReactNode;
  active?: boolean;
  className?: string;
}

export function TextShimmer({ children, active = true, className }: TextShimmerProps) {
  return (
    <span className={cn(active ? "snap-text-shimmer" : "text-muted-foreground", className)}>
      {children}
    </span>
  );
}
