import { normalizeAccelerator } from "@snap/core";
import { cn } from "@snap/design";
import type { ReactNode } from "react";

export function SettingsSection({
  title,
  action,
  children,
}: {
  readonly title: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2 px-0.5">
        <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
        {action}
      </div>
      <div className="overflow-hidden rounded-xl border bg-card shadow-[var(--shadow-card)]">
        {children}
      </div>
    </section>
  );
}

export function SettingsRow({
  label,
  description,
  badge,
  control,
  vertical = false,
  tone = "default",
  children,
}: {
  readonly label: string;
  readonly description?: string;
  readonly badge?: ReactNode;
  readonly control?: ReactNode;
  readonly vertical?: boolean;
  readonly tone?: "default" | "warning" | "active";
  readonly children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex border-t border-border first:border-t-0 px-3.5 py-2.5",
        vertical ? "flex-col gap-2.5" : "min-h-12 items-center justify-between gap-3.5",
        tone === "warning" && "bg-warning-soft/50",
        tone === "active" && "bg-muted/60",
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[12.5px] font-medium text-foreground">{label}</span>
          {badge}
        </div>
        {description ? (
          <span className="text-[11.5px] leading-snug text-muted-foreground">{description}</span>
        ) : null}
      </div>
      {control ? <div className="flex shrink-0 items-center gap-2">{control}</div> : null}
      {children}
    </div>
  );
}

export interface SegmentedOption<T extends string | number> {
  readonly value: T;
  readonly label: string;
  readonly disabled?: boolean;
}

export function SegmentedControl<T extends string | number>({
  value,
  options,
  ariaLabel,
  disabled = false,
  onValueChange,
}: {
  readonly value: T;
  readonly options: readonly SegmentedOption<T>[];
  readonly ariaLabel: string;
  readonly disabled?: boolean;
  readonly onValueChange: (value: T) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-lg border border-border bg-muted p-0.5"
    >
      {options.map((option) => {
        const active = option.value === value;
        const isDisabled = disabled || option.disabled;
        return (
          <button
            key={String(option.value)}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={isDisabled}
            onClick={() => onValueChange(option.value)}
            className={cn(
              "inline-flex h-full items-center justify-center rounded-md px-2 text-[11.5px] font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-45",
              active
                ? "bg-card text-foreground shadow-[var(--shadow-btn-secondary)]"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

const CODE_TO_KEY: Readonly<Record<string, string>> = {
  Space: "Space",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Enter: "Return",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Minus: "Minus",
  Equal: "Equal",
  BracketLeft: "[",
  BracketRight: "]",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  Backquote: "`",
};

/**
 * Converts a browser KeyboardEvent (using `event.code` to avoid macOS Option dead-key glyphs)
 * into a canonical Electron accelerator string, or null if incomplete/invalid.
 */
export function keyboardEventToAccelerator(event: KeyboardEvent): string | null {
  const modifierCodes = new Set([
    "ControlLeft",
    "ControlRight",
    "ShiftLeft",
    "ShiftRight",
    "AltLeft",
    "AltRight",
    "MetaLeft",
    "MetaRight",
  ]);
  if (modifierCodes.has(event.code)) return null;

  const mods: string[] = [];
  if (event.ctrlKey) mods.push("Control");
  if (event.altKey) mods.push("Alt");
  if (event.shiftKey) mods.push("Shift");
  if (event.metaKey) mods.push("Command");
  if (mods.length === 0) return null;

  let key: string | null = null;
  if (event.code.startsWith("Key") && event.code.length === 4) {
    key = event.code.slice(3).toUpperCase();
  } else if (event.code.startsWith("Digit") && event.code.length === 6) {
    key = event.code.slice(5);
  } else if (/^F([1-9]|1[0-2])$/.test(event.code)) {
    key = event.code;
  } else if (event.code in CODE_TO_KEY) {
    key = CODE_TO_KEY[event.code] ?? null;
  }

  if (!key) return null;
  return normalizeAccelerator([...mods, key].join("+"));
}
