import NumberFlow, { type Format } from "@number-flow/react";
import { cn } from "../../lib/utils";

export interface NumberTickerProps {
  value: number;
  format?: Format;
  prefix?: string;
  suffix?: string;
  className?: string;
}

export function NumberTicker({ value, format, prefix, suffix, className }: NumberTickerProps) {
  return (
    <NumberFlow
      value={value}
      format={format}
      prefix={prefix}
      suffix={suffix}
      className={cn("font-mono tabular-nums", className)}
    />
  );
}
