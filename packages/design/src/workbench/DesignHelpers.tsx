import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { CheckIcon, XIcon } from "lucide-react";
import { cn } from "../lib/utils";

export type PreviewState = "default" | "hover" | "focus" | "active" | "disabled" | "loading";

export function previewState(state: PreviewState): Record<string, unknown> {
  if (state === "hover" || state === "focus" || state === "active") {
    return { "data-preview": state };
  }
  if (state === "disabled") {
    return { disabled: true };
  }
  return {};
}

function parseRgb(color: string): [number, number, number] | null {
  const match = color.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
  if (!match) return null;
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
  return [r, g, b];
}

function toLinear(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(bg: [number, number, number], fg: [number, number, number]): number {
  const l1 = relativeLuminance(bg);
  const l2 = relativeLuminance(fg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export interface ColorPairProps {
  name: string;
  bgClass: string;
  fgClass: string;
  tokens: string;
  themeKey: string;
}

export function ColorPair({ name, bgClass, fgClass, tokens, themeKey }: ColorPairProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [ratio, setRatio] = useState<number | null>(null);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (!boxRef.current || !textRef.current) return;
      const bg = parseRgb(getComputedStyle(boxRef.current).backgroundColor);
      const fg = parseRgb(getComputedStyle(textRef.current).color);
      if (bg && fg) {
        setRatio(contrastRatio(bg, fg));
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [themeKey]);

  const grade =
    ratio === null
      ? "—"
      : ratio >= 7
        ? "AAA"
        : ratio >= 4.5
          ? "AA"
          : ratio >= 3
            ? "AA Large"
            : "Low";

  return (
    <div className="flex flex-col overflow-hidden rounded-lg border bg-card">
      <div ref={boxRef} className={cn("flex h-16 items-end justify-between px-3 py-2.5", bgClass)}>
        <span ref={textRef} className={cn("text-lg font-medium leading-none", fgClass)}>
          Aa
        </span>
        <span className={cn("font-mono text-xs tabular-nums opacity-85", fgClass)}>
          {ratio !== null ? `${ratio.toFixed(1)}:1 ${grade}` : "…"}
        </span>
      </div>
      <div className="flex flex-col gap-0.5 border-t px-3 py-2">
        <span className="text-xs font-medium text-foreground">{name}</span>
        <span className="break-words font-mono text-[11px] leading-snug text-muted-foreground">
          {tokens}
        </span>
      </div>
    </div>
  );
}

export interface StateMatrixProps<Row extends string> {
  rows: readonly Row[];
  states: readonly PreviewState[];
  rowLabel?: (row: Row) => string;
  render: (row: Row, state: PreviewState) => ReactNode;
}

export function StateMatrix<Row extends string>({
  rows,
  states,
  rowLabel,
  render,
}: StateMatrixProps<Row>) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-xs">
        <thead>
          <tr className="border-b text-muted-foreground">
            <th className="py-2 pr-4 font-medium">Variant</th>
            {states.map((state) => (
              <th key={state} className="px-2 py-2 font-medium capitalize">
                {state}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row} className="border-b last:border-b-0">
              <td className="py-3 pr-4 font-mono text-xs text-muted-foreground">
                {rowLabel ? rowLabel(row) : row}
              </td>
              {states.map((state) => (
                <td key={state} className="px-2 py-3 align-middle">
                  {render(row, state)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface DoDontPairProps {
  title: string;
  doLabel: string;
  dontLabel: string;
  doExample: ReactNode;
  dontExample: ReactNode;
}

export function DoDontPair({ title, doLabel, dontLabel, doExample, dontExample }: DoDontPairProps) {
  return (
    <div className="flex flex-col gap-2">
      <h4 className="text-sm font-medium text-foreground">{title}</h4>
      <div className="grid gap-3 md:grid-cols-2">
        <div className="flex flex-col gap-3 rounded-xl border bg-card p-4">
          <div className="flex items-center gap-1.5 text-xs font-medium text-positive">
            <CheckIcon className="size-3.5" />
            <span>Do</span>
          </div>
          <div className="flex min-h-16 items-center">{doExample}</div>
          <p className="text-xs text-muted-foreground">{doLabel}</p>
        </div>

        <div className="flex flex-col gap-3 rounded-xl border bg-card p-4">
          <div className="flex items-center gap-1.5 text-xs font-medium text-destructive">
            <XIcon className="size-3.5" />
            <span>Don&apos;t</span>
          </div>
          <div className="flex min-h-16 items-center">{dontExample}</div>
          <p className="text-xs text-muted-foreground">{dontLabel}</p>
        </div>
      </div>
    </div>
  );
}
